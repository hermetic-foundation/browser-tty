import type {
  AppearanceProgramBackend,
  PublicProgramBackground,
  PublicTheme,
} from "../../shared/appearance-protocol.js";

export type ProgramBackgroundBackend = AppearanceProgramBackend;
export type ProgramBackgroundDefinition = PublicProgramBackground;

export interface ProgramCanvasSize {
  readonly width: number;
  readonly height: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly devicePixelRatio: number;
  readonly renderScale: number;
}

export interface ProgramBackgroundPlatform {
  readonly createMessageChannel: () => MessageChannel;
  readonly createProgramFrame: () => HTMLIFrameElement;
  readonly setTimer?: (callback: () => void, milliseconds: number) => number;
  readonly clearTimer?: (handle: number) => void;
}

export interface PreparedProgramBackground {
  readonly backend: ProgramBackgroundBackend;
  readonly element: HTMLIFrameElement;
  /** Verify that no failure raced the transactional handoff. */
  activate(): boolean;
  /** Reveal the already-connected frame without detaching its browsing context. */
  commit(): void;
  destroy(): void;
  draw(timeSeconds: number): void;
  resize(size: ProgramCanvasSize): void;
  setMotionAllowed(allowed: boolean): void;
}

interface ProgramFrameMessage {
  readonly type?: unknown;
  readonly message?: unknown;
}

const MAX_PROGRAM_DIMENSION = 4_096;
const MAX_PROGRAM_PIXELS = 4_194_304;
export const PROGRAM_BACKGROUND_DISPOSE_TIMEOUT_MS = 250;

const PROGRAM_FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob:",
  "style-src 'unsafe-inline'",
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "img-src 'none'",
  "media-src 'none'",
  "font-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/**
 * A fixed bootstrap document. User source crosses only a transferred message
 * port and is imported as a Blob module inside the opaque-origin sandbox.
 *
 * A self-contained user module default-exports a sync or async factory. The
 * factory receives a canvas, the requested Canvas2D/WebGL2/WebGPU context, the
 * backend name, and an immutable resolved theme. It may return sync or async
 * `resize`, `frame`, `motion`, and `dispose` hooks. Canvas2D explicitly keeps
 * alpha; WebGL2 keeps alpha/premultiplication and disables preserved buffers;
 * WebGPU surface configuration remains the program's responsibility.
 */
export const PROGRAM_BACKGROUND_DOCUMENT = `<!doctype html>
<html>
  <head>
    <meta charset="UTF-8">
    <meta http-equiv="x-dns-prefetch-control" content="off">
    <meta http-equiv="Content-Security-Policy" content="${PROGRAM_FRAME_CSP}">
    <style>
      html, body, canvas { width: 100%; height: 100%; margin: 0; overflow: hidden; }
      canvas { display: block; }
    </style>
  </head>
  <body>
    <canvas aria-hidden="true"></canvas>
    <script>
      (() => {
        "use strict";
        const canvas = document.querySelector("canvas");
        const outboundGlobals = Object.freeze([
          "RTCPeerConnection",
          "webkitRTCPeerConnection",
          "WebSocket",
          "EventSource",
          "XMLHttpRequest",
          "WebTransport",
          "Worker",
          "SharedWorker",
          "fetch",
        ]);
        for (const name of outboundGlobals) {
          try {
            Object.defineProperty(globalThis, name, {
              configurable: false,
              enumerable: false,
              value: undefined,
              writable: false,
            });
          } catch {
            try { globalThis[name] = undefined; } catch {}
          }
        }
        let port;
        let instance;
        let disposed = false;
        let failed = false;
        let frameNumber = 0;
        let lastTime = 0;
        let work = Promise.resolve();
        let lifecycleSequence = 0;
        let lifecycleDrainQueued = false;
        let queuedResize;
        let queuedFrame;
        let queuedMotion;

        const errorText = (value) => {
          try {
            const text = value instanceof Error
              ? value.message
              : typeof value === "string"
                ? value
                : String(value);
            return text.slice(0, 1024) || "Programmable background failed.";
          } catch {
            return "Programmable background failed.";
          }
        };
        const send = (message) => {
          if (!disposed) port?.postMessage(message);
        };
        const fatal = (error) => {
          if (failed || disposed) return;
          failed = true;
          send({ type: "error", message: errorText(error) });
        };
        const invoke = async (name, argument) => {
          const hook = instance?.[name];
          if (hook === undefined) return;
          if (typeof hook !== "function") {
            throw new TypeError(
              "The programmable background " + name + " hook must be a function.",
            );
          }
          await hook.call(instance, argument);
        };
        const applySize = async (size) => {
          if (
            !Number.isSafeInteger(size?.width) ||
            !Number.isSafeInteger(size?.height) ||
            size.width <= 0 ||
            size.height <= 0
          ) {
            throw new TypeError("The programmable background size is invalid.");
          }
          canvas.width = size.width;
          canvas.height = size.height;
          await invoke("resize", Object.freeze({ ...size }));
        };
        const renderFrame = async (time) => {
          const boundedTime = Number.isFinite(time) && time >= 0 ? time : lastTime;
          const frame = Object.freeze({
            time: boundedTime,
            delta: Math.max(0, boundedTime - lastTime),
            frame: frameNumber,
          });
          lastTime = boundedTime;
          frameNumber += 1;
          await invoke("frame", frame);
        };
        const takeLifecycle = () => {
          let kind;
          let entry;
          if (queuedResize !== undefined) {
            kind = "resize";
            entry = queuedResize;
          }
          if (
            queuedFrame !== undefined &&
            (entry === undefined || queuedFrame.sequence < entry.sequence)
          ) {
            kind = "frame";
            entry = queuedFrame;
          }
          if (
            queuedMotion !== undefined &&
            (entry === undefined || queuedMotion.sequence < entry.sequence)
          ) {
            kind = "motion";
            entry = queuedMotion;
          }
          if (entry === undefined) return;
          if (kind === "resize") queuedResize = undefined;
          else if (kind === "frame") queuedFrame = undefined;
          else queuedMotion = undefined;
          return { kind, value: entry.value };
        };
        const drainLifecycle = () => {
          if (lifecycleDrainQueued || disposed || failed) return;
          lifecycleDrainQueued = true;
          work = work.then(async () => {
            while (!disposed && !failed) {
              const next = takeLifecycle();
              if (next === undefined) return;
              if (next.kind === "resize") {
                await applySize(next.value);
              } else if (next.kind === "frame") {
                await renderFrame(next.value);
              } else {
                await invoke("motion", Object.freeze({ allowed: next.value }));
              }
            }
          }).catch(fatal).finally(() => {
            lifecycleDrainQueued = false;
            if (
              !disposed &&
              !failed &&
              (queuedResize !== undefined ||
                queuedFrame !== undefined ||
                queuedMotion !== undefined)
            ) {
              drainLifecycle();
            }
          });
        };
        const queueLifecycle = (kind, value) => {
          const entry = { sequence: lifecycleSequence, value };
          lifecycleSequence += 1;
          if (kind === "resize") queuedResize = entry;
          else if (kind === "frame") queuedFrame = entry;
          else queuedMotion = entry;
          drainLifecycle();
        };
        const dispose = async () => {
          if (disposed) return;
          disposed = true;
          queuedResize = undefined;
          queuedFrame = undefined;
          queuedMotion = undefined;
          try {
            // Never overlap lifecycle hooks. The parent keeps this browsing
            // context connected while the current hook and cleanup settle,
            // with a hard timeout as the last-resort realm teardown.
            await work.catch(() => undefined);
            await invoke("dispose", undefined);
          } catch {}
          try {
            port?.postMessage({ type: "disposed" });
          } catch {
            port?.close();
          }
        };

        addEventListener("error", (event) => {
          event.preventDefault();
          fatal(event.error ?? event.message);
        });
        addEventListener("unhandledrejection", (event) => {
          event.preventDefault();
          fatal(event.reason);
        });
        canvas.addEventListener("contextlost", (event) => {
          event.preventDefault();
          fatal("The Canvas2D context was lost.");
        });
        canvas.addEventListener("webglcontextlost", (event) => {
          event.preventDefault();
          fatal("The WebGL2 context was lost.");
        });

        const initialize = (event) => {
          const init = event.data;
          const transferred = event.ports[0];
          if (
            event.source !== parent ||
            init?.type !== "browser-tty-program-init" ||
            transferred === undefined
          ) {
            return;
          }
          removeEventListener("message", initialize);
          port = transferred;
          port.addEventListener("message", (portEvent) => {
            const message = portEvent.data;
            if (disposed || typeof message !== "object" || message === null) {
              return;
            }
            if (message.type === "dispose") {
              void dispose();
            } else if (failed) {
              return;
            } else if (message.type === "resize") {
              queueLifecycle("resize", message.size);
            } else if (message.type === "frame") {
              queueLifecycle("frame", message.time);
            } else if (message.type === "motion") {
              queueLifecycle("motion", message.allowed === true);
            }
          });
          port.start();

          void (async () => {
            await applySize(init.size);
            const context = init.backend === "canvas2d"
              ? canvas.getContext("2d", { alpha: true })
              : init.backend === "webgl2"
                ? canvas.getContext("webgl2", {
                    alpha: true,
                    premultipliedAlpha: true,
                    preserveDrawingBuffer: false,
                  })
                : canvas.getContext("webgpu");
            if (context === null) {
              throw new Error(
                "The requested " + init.backend + " background backend is unavailable.",
              );
            }
            const moduleUrl = URL.createObjectURL(
              new Blob([init.code], { type: "text/javascript" }),
            );
            let module;
            try {
              module = await import(moduleUrl);
            } finally {
              URL.revokeObjectURL(moduleUrl);
            }
            if (typeof module.default !== "function") {
              throw new TypeError(
                "Programmable background code must export a default factory function.",
              );
            }
            const theme = Object.freeze({
              ...init.theme,
              palette: Object.freeze([...init.theme.palette]),
            });
            const created = await module.default(Object.freeze({
              canvas,
              context,
              backend: init.backend,
              theme,
            }));
            if (created !== undefined && created !== null && typeof created !== "object") {
              throw new TypeError(
                "The programmable background factory must return an object or nothing.",
              );
            }
            instance = created ?? Object.freeze({});
            for (const hookName of ["resize", "frame", "motion", "dispose"]) {
              const hook = instance[hookName];
              if (hook !== undefined && typeof hook !== "function") {
                throw new TypeError(
                  "The programmable background " + hookName + " hook must be a function.",
                );
              }
            }
            await invoke("motion", Object.freeze({
              allowed: init.motionAllowed === true,
            }));
            await invoke("resize", Object.freeze({ ...init.size }));
            await renderFrame(0);
            send({ type: "ready" });
          })().catch(fatal);
        };
        addEventListener("message", initialize);
      })();
    </script>
  </body>
</html>`;

function abortError(): DOMException {
  return new DOMException("Background preparation was superseded.", "AbortError");
}

function frameError(message: unknown): Error {
  return new Error(
    typeof message === "string" && message.length > 0
      ? message.slice(0, 1024)
      : "Programmable background execution failed.",
  );
}

function setDisposalTimer(
  platform: ProgramBackgroundPlatform,
  callback: () => void,
): number {
  return platform.setTimer?.(callback, PROGRAM_BACKGROUND_DISPOSE_TIMEOUT_MS) ??
    (globalThis.setTimeout(
      callback,
      PROGRAM_BACKGROUND_DISPOSE_TIMEOUT_MS,
    ) as unknown as number);
}

function clearDisposalTimer(
  platform: ProgramBackgroundPlatform,
  handle: number,
): void {
  if (platform.clearTimer !== undefined) platform.clearTimer(handle);
  else globalThis.clearTimeout(handle);
}

function validateProgramCanvasSize(size: ProgramCanvasSize): void {
  if (
    !Number.isSafeInteger(size.width) ||
    !Number.isSafeInteger(size.height) ||
    size.width <= 0 ||
    size.height <= 0 ||
    size.width > MAX_PROGRAM_DIMENSION ||
    size.height > MAX_PROGRAM_DIMENSION ||
    size.width * size.height > MAX_PROGRAM_PIXELS ||
    !Number.isFinite(size.cssWidth) ||
    !Number.isFinite(size.cssHeight) ||
    size.cssWidth <= 0 ||
    size.cssHeight <= 0 ||
    !Number.isFinite(size.devicePixelRatio) ||
    size.devicePixelRatio < 1 ||
    size.devicePixelRatio > 4 ||
    !Number.isFinite(size.renderScale) ||
    size.renderScale < 0.25 ||
    size.renderScale > 1
  ) {
    throw new RangeError("The programmable background size exceeds its bounds.");
  }
}

export async function prepareProgramBackground(
  background: ProgramBackgroundDefinition,
  theme: PublicTheme,
  host: HTMLElement,
  initialSize: ProgramCanvasSize,
  initialMotionAllowed: boolean,
  platform: ProgramBackgroundPlatform,
  signal: AbortSignal,
  onLost: (error: Error) => void,
): Promise<PreparedProgramBackground> {
  if (signal.aborted) throw abortError();
  validateProgramCanvasSize(initialSize);
  const frame = platform.createProgramFrame();
  const channel = platform.createMessageChannel();
  frame.className =
    `terminal-background-media terminal-background-program terminal-background-${background.backend}`;
  frame.dataset.backgroundBackend = background.backend;
  frame.dataset.backgroundFrame = "0";
  frame.dataset.backgroundHeight = String(initialSize.height);
  frame.dataset.backgroundStage = "preparing";
  frame.dataset.backgroundWidth = String(initialSize.width);
  frame.setAttribute("allow", "webgpu");
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.inert = true;
  frame.referrerPolicy = "no-referrer";
  frame.tabIndex = -1;
  frame.srcdoc = PROGRAM_BACKGROUND_DOCUMENT;

  let removed = false;
  let teardownStarted = false;
  let failed = false;
  let initialized = false;
  let loadCount = 0;
  let frameCount = 0;
  let disposalTimer: number | undefined;
  let settle: ((driver: PreparedProgramBackground) => void) | undefined;
  let rejectPreparation: ((error: unknown) => void) | undefined;

  const post = (message: object): boolean => {
    if (removed || teardownStarted || failed) return false;
    channel.port1.postMessage(message);
    return true;
  };
  const removeFrame = (): void => {
    if (removed) return;
    removed = true;
    if (disposalTimer !== undefined) {
      clearDisposalTimer(platform, disposalTimer);
      disposalTimer = undefined;
    }
    frame.removeEventListener("load", onLoad);
    signal.removeEventListener("abort", onAbort);
    channel.port1.removeEventListener("message", onPortMessage);
    channel.port1.removeEventListener("messageerror", onPortMessageError);
    channel.port1.close();
    channel.port2.close();
    frame.remove();
  };
  const destroy = (): void => {
    if (removed || teardownStarted) return;
    teardownStarted = true;
    frame.removeEventListener("load", onLoad);
    signal.removeEventListener("abort", onAbort);
    frame.dataset.backgroundStage = "disposing";
    // Before readiness there is no user instance to dispose. Ready frames stay
    // connected but CSS-hidden until their hook acknowledges or the hard bound
    // expires, so Chromium can actually run asynchronous cleanup.
    if (!initialized) {
      removeFrame();
      return;
    }
    try {
      channel.port1.postMessage({ type: "dispose" });
      disposalTimer = setDisposalTimer(platform, removeFrame);
    } catch {
      removeFrame();
    }
  };
  const fail = (error: Error): void => {
    if (removed || teardownStarted || failed) return;
    failed = true;
    if (!initialized) {
      destroy();
      rejectPreparation?.(error);
      return;
    }
    onLost(error);
  };
  const onAbort = (): void => {
    if (initialized) return;
    destroy();
    rejectPreparation?.(abortError());
  };
  const onPortMessage = (event: MessageEvent<unknown>): void => {
    if (removed) return;
    const message = event.data as ProgramFrameMessage | null;
    if (typeof message !== "object" || message === null) return;
    if (message.type === "disposed") {
      if (teardownStarted) removeFrame();
      return;
    }
    if (teardownStarted || failed) return;
    if (message.type === "error") {
      fail(frameError(message.message));
      return;
    }
    if (message.type !== "ready" || initialized) return;
    initialized = true;
    frame.dataset.backgroundStage = "prepared";
    signal.removeEventListener("abort", onAbort);
    settle?.(driver);
  };
  const onPortMessageError = (): void => {
    fail(new Error("Programmable background messaging failed."));
  };
  const onLoad = (): void => {
    loadCount += 1;
    if (loadCount > 1) {
      fail(new Error("The programmable background frame navigated unexpectedly."));
      return;
    }
    const target = frame.contentWindow;
    if (target === null) {
      fail(new Error("The programmable background frame is unavailable."));
      return;
    }
    try {
      target.postMessage(
        {
          type: "browser-tty-program-init",
          backend: background.backend,
          code: background.code,
          motionAllowed: initialMotionAllowed,
          size: initialSize,
          theme,
        },
        "*",
        [channel.port2],
      );
    } catch (error) {
      fail(error instanceof Error ? error : frameError(error));
    }
  };
  const driver: PreparedProgramBackground = {
    element: frame,
    backend: background.backend,
    activate: () => initialized && !removed && !teardownStarted && !failed,
    commit() {
      if (removed || teardownStarted || failed) return;
      delete frame.dataset.backgroundStage;
    },
    destroy,
    draw(timeSeconds) {
      if (!post({ type: "frame", time: timeSeconds })) return;
      frameCount = Math.min(frameCount + 1, 1_000_000_000);
      frame.dataset.backgroundFrame = String(frameCount);
    },
    resize(size) {
      validateProgramCanvasSize(size);
      frame.dataset.backgroundHeight = String(size.height);
      frame.dataset.backgroundWidth = String(size.width);
      post({ type: "resize", size });
    },
    setMotionAllowed(allowed) {
      post({ type: "motion", allowed });
    },
  };

  channel.port1.addEventListener("message", onPortMessage);
  channel.port1.addEventListener("messageerror", onPortMessageError);
  channel.port1.start();
  signal.addEventListener("abort", onAbort, { once: true });
  frame.addEventListener("load", onLoad);

  const prepared = new Promise<PreparedProgramBackground>((resolve, reject) => {
    settle = resolve;
    rejectPreparation = reject;
  });
  host.append(frame);
  return prepared;
}
