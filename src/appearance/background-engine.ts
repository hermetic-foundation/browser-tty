import type {
  PublicBackground,
  PublicProfileBackground,
  PublicTheme,
} from "../../shared/appearance-protocol.js";
import {
  MAX_BACKGROUND_MEDIA_DIMENSION,
  MAX_BACKGROUND_MEDIA_PIXELS,
} from "../../shared/appearance-limits.js";
import {
  prepareProgramBackground,
  type PreparedProgramBackground,
  type ProgramBackgroundDefinition,
  type ProgramBackgroundPlatform,
  type ProgramCanvasSize,
  type ProgramBackgroundBackend,
} from "./program-background.js";

export {
  MAX_BACKGROUND_MEDIA_DIMENSION,
  MAX_BACKGROUND_MEDIA_PIXELS,
} from "../../shared/appearance-limits.js";

export type ResolvedBackground = PublicBackground | PublicProfileBackground;

export const MAX_BACKGROUND_FPS = 60;
export const MAX_BACKGROUND_RENDER_SCALE = 1;
export const MAX_BACKGROUND_PIXELS = 4_194_304;
export const BACKGROUND_PREPARATION_TIMEOUT_MS = 10_000;

const MAX_BACKGROUND_DIMENSION = 4_096;
const LOW_FPS_TIMER_THRESHOLD_MILLISECONDS = 40;
const FRAME_BUDGET_MILLISECONDS = 17;

type ProgramBackground = Extract<ResolvedBackground, { kind: "program" }>;
type BackgroundBackend = ProgramBackgroundBackend | "image" | "solid" | "video";

interface MotionPreference {
  readonly matches: boolean;
  addEventListener(type: "change", listener: EventListener): void;
  removeEventListener(type: "change", listener: EventListener): void;
}

interface VisibilityTarget {
  addEventListener(type: "visibilitychange", listener: EventListener): void;
  removeEventListener(type: "visibilitychange", listener: EventListener): void;
}

interface PageLifecycleTarget {
  addEventListener(type: "pagehide" | "pageshow", listener: EventListener): void;
  removeEventListener(type: "pagehide" | "pageshow", listener: EventListener): void;
}

interface BackgroundResizeObserver {
  observe(target: Element): void;
  disconnect(): void;
}

export interface BackgroundPlatform extends ProgramBackgroundPlatform {
  readonly origin: string;
  readonly motionPreference: MotionPreference;
  readonly visibilityTarget: VisibilityTarget;
  readonly pageLifecycleTarget?: PageLifecycleTarget;
  readonly createImage: () => HTMLImageElement;
  readonly createSolid: () => HTMLDivElement;
  readonly createVideo: () => HTMLVideoElement;
  readonly createResizeObserver: (
    callback: ResizeObserverCallback,
  ) => BackgroundResizeObserver;
  readonly requestFrame: (callback: FrameRequestCallback) => number;
  readonly cancelFrame: (handle: number) => void;
  readonly setTimer?: (callback: () => void, milliseconds: number) => number;
  readonly clearTimer?: (handle: number) => void;
  readonly devicePixelRatio: () => number;
  readonly isVisible: () => boolean;
}

interface PreparedBackground {
  readonly element: HTMLElement;
  readonly backend: BackgroundBackend;
  /** Complete the no-await handoff into `active`; false requests fallback. */
  activate?(): boolean;
  /** Commit a connected staging layer without reparenting its iframe. */
  commit?(): void;
  prepareFallback?(): Promise<PreparedBackground>;
  destroy(): void;
  resize(): void;
  setMotionAllowed(allowed: boolean): void;
}

interface CanvasSize {
  readonly width: number;
  readonly height: number;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function setPlatformTimer(
  platform: BackgroundPlatform,
  callback: () => void,
  milliseconds: number,
): number {
  return platform.setTimer?.(callback, milliseconds) ??
    (globalThis.setTimeout(callback, milliseconds) as unknown as number);
}

function clearPlatformTimer(platform: BackgroundPlatform, handle: number): void {
  if (platform.clearTimer !== undefined) platform.clearTimer(handle);
  else globalThis.clearTimeout(handle);
}

export function boundedCanvasSize(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
  renderScale: number,
): CanvasSize {
  const ratio =
    clamp(Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1, 1, 4) *
    clamp(Number.isFinite(renderScale) ? renderScale : 1, 0.25, 1);
  let width = clamp(
    Math.floor(Math.max(1, cssWidth) * ratio),
    1,
    MAX_BACKGROUND_DIMENSION,
  );
  let height = clamp(
    Math.floor(Math.max(1, cssHeight) * ratio),
    1,
    MAX_BACKGROUND_DIMENSION,
  );
  const pixels = width * height;
  if (pixels > MAX_BACKGROUND_PIXELS) {
    const reduction = Math.sqrt(MAX_BACKGROUND_PIXELS / pixels);
    width = Math.max(1, Math.floor(width * reduction));
    height = Math.max(1, Math.floor(height * reduction));
  }
  return { width, height };
}

function browserPlatform(host: HTMLElement): BackgroundPlatform {
  const document = host.ownerDocument;
  const view = document.defaultView;
  if (view === null) throw new Error("The background host has no browser window.");
  return {
    origin: document.location.origin,
    motionPreference: view.matchMedia("(prefers-reduced-motion: reduce)"),
    visibilityTarget: document,
    pageLifecycleTarget: view,
    createMessageChannel: () => new view.MessageChannel(),
    createProgramFrame: () => document.createElement("iframe"),
    createImage: () => document.createElement("img"),
    createSolid: () => document.createElement("div"),
    createVideo: () => document.createElement("video"),
    createResizeObserver: (callback) => new view.ResizeObserver(callback),
    requestFrame: (callback) => view.requestAnimationFrame(callback),
    cancelFrame: (handle) => view.cancelAnimationFrame(handle),
    setTimer: (callback, milliseconds) => view.setTimeout(callback, milliseconds),
    clearTimer: (handle) => view.clearTimeout(handle),
    devicePixelRatio: () => view.devicePixelRatio,
    isVisible: () => document.visibilityState === "visible",
  };
}

function assetUrl(value: string, origin: string): string {
  const base = new URL(origin);
  const parsed = new URL(value, base);
  if (
    parsed.origin !== base.origin ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new Error("Background assets must stay on the application origin.");
  }
  return parsed.href;
}

function decorateElement(element: HTMLElement, backend: BackgroundBackend): void {
  element.className = `terminal-background-media terminal-background-${backend}`;
  element.dataset.backgroundBackend = backend;
  element.setAttribute("aria-hidden", "true");
}

function solidDriver(
  color: string,
  platform: BackgroundPlatform,
): PreparedBackground {
  const element = platform.createSolid();
  decorateElement(element, "solid");
  element.style.backgroundColor = color;
  return {
    element,
    backend: "solid",
    destroy: () => element.remove(),
    resize() {},
    setMotionAllowed() {},
  };
}

function abortError(): DOMException {
  return new DOMException("Background preparation was superseded.", "AbortError");
}

function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function validateMediaDimensions(
  width: number,
  height: number,
  description: string,
): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_BACKGROUND_MEDIA_DIMENSION ||
    height > MAX_BACKGROUND_MEDIA_DIMENSION ||
    width * height > MAX_BACKGROUND_MEDIA_PIXELS
  ) {
    throw new Error(
      `${description} exceeds the supported decoded dimensions or pixel limit.`,
    );
  }
}
async function decodeImage(
  image: HTMLImageElement,
  signal: AbortSignal,
  description: string,
): Promise<void> {
  await raceAbort(image.decode(), signal);
  validateMediaDimensions(image.naturalWidth, image.naturalHeight, description);
}

async function imageDriver(
  background: Extract<ResolvedBackground, { kind: "image" }>,
  platform: BackgroundPlatform,
  signal: AbortSignal,
): Promise<PreparedBackground> {
  const image = platform.createImage();
  decorateElement(image, "image");
  image.alt = "";
  image.draggable = false;
  image.decoding = "async";
  image.style.objectFit = background.fit;
  image.style.objectPosition = background.position.replace("-", " ");
  image.src = assetUrl(background.url, platform.origin);
  try {
    await decodeImage(image, signal, "The configured background image");
  } catch (error) {
    image.removeAttribute("src");
    throw error;
  }
  return {
    element: image,
    backend: "image",
    destroy() {
      image.removeAttribute("src");
      image.remove();
    },
    resize() {},
    setMotionAllowed() {},
  };
}

function waitForVideoState(
  video: HTMLVideoElement,
  signal: AbortSignal,
  readyState: number,
  eventName: "loadeddata" | "loadedmetadata",
): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  if (video.readyState >= readyState) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener(eventName, onLoaded);
      video.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("The configured background video could not be decoded."));
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    video.addEventListener(eventName, onLoaded, { once: true });
    video.addEventListener("error", onError, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    video.load();
  });
}

async function validatePoster(
  url: string,
  platform: BackgroundPlatform,
  signal: AbortSignal,
): Promise<string> {
  const resolved = assetUrl(url, platform.origin);
  const probe = platform.createImage();
  probe.decoding = "async";
  probe.src = resolved;
  try {
    await decodeImage(probe, signal, "The configured background video poster");
    return resolved;
  } finally {
    probe.removeAttribute("src");
  }
}

async function videoDriver(
  background: Extract<ResolvedBackground, { kind: "video" }>,
  platform: BackgroundPlatform,
  signal: AbortSignal,
  onInvalidDimensions: () => void,
): Promise<PreparedBackground> {
  const video = platform.createVideo();
  decorateElement(video, "video");
  video.autoplay = false;
  video.controls = false;
  video.defaultMuted = true;
  video.disablePictureInPicture = true;
  video.loop = true;
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.style.objectFit = background.fit;
  video.style.objectPosition = background.position.replace("-", " ");
  try {
    // Resolve the primary URL before retaining a decoded poster. Both
    // assignments live inside the cleanup boundary so malformed URLs and
    // rapid cancellation cannot strand detached media resources.
    const resolvedVideoUrl = assetUrl(background.url, platform.origin);
    if (background.posterUrl !== undefined) {
      video.poster = await validatePoster(background.posterUrl, platform, signal);
    }
    video.src = resolvedVideoUrl;
    // Inspect metadata before asking the browser to allocate decoded frames.
    await waitForVideoState(video, signal, 1, "loadedmetadata");
    validateMediaDimensions(
      video.videoWidth,
      video.videoHeight,
      "The configured background video",
    );
    video.preload = "auto";
    await waitForVideoState(video, signal, 2, "loadeddata");
    validateMediaDimensions(
      video.videoWidth,
      video.videoHeight,
      "The configured background video",
    );
    video.preload = "metadata";
  } catch (error) {
    video.pause();
    video.removeAttribute("src");
    video.removeAttribute("poster");
    video.load();
    throw error;
  }
  let failed = false;
  const fail = () => {
    if (failed) return;
    failed = true;
    video.pause();
    video.removeAttribute("src");
    video.removeAttribute("poster");
    video.load();
    onInvalidDimensions();
  };
  const onResize = () => {
    if (failed) return;
    try {
      validateMediaDimensions(
        video.videoWidth,
        video.videoHeight,
        "The configured background video",
      );
    } catch { fail(); }
  };
  video.addEventListener("resize", onResize);
  video.addEventListener("error", fail);
  return {
    element: video,
    backend: "video",
    destroy() {
      video.removeEventListener("resize", onResize);
      video.removeEventListener("error", fail);
      video.pause();
      video.removeAttribute("src");
      video.removeAttribute("poster");
      video.load();
      video.remove();
    },
    resize() {},
    setMotionAllowed(allowed) {
      if (failed) return;
      if (!allowed) {
        video.pause();
        return;
      }
      void video.play().catch(() => undefined);
    },
  };
}

function programCanvasSize(
  background: ProgramBackgroundDefinition,
  host: HTMLElement,
  platform: BackgroundPlatform,
): ProgramCanvasSize {
  const cssWidth = Math.max(1, host.clientWidth);
  const cssHeight = Math.max(1, host.clientHeight);
  const candidateRatio = platform.devicePixelRatio();
  const devicePixelRatio = clamp(
    Number.isFinite(candidateRatio) ? candidateRatio : 1,
    1,
    4,
  );
  const renderScale = clamp(
    background.renderScale,
    0.25,
    MAX_BACKGROUND_RENDER_SCALE,
  );
  const size = boundedCanvasSize(
    cssWidth,
    cssHeight,
    devicePixelRatio,
    renderScale,
  );
  return {
    ...size,
    cssWidth,
    cssHeight,
    devicePixelRatio,
    renderScale,
  };
}

function sameProgramSize(
  left: ProgramCanvasSize,
  right: ProgramCanvasSize,
): boolean {
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.cssWidth === right.cssWidth &&
    left.cssHeight === right.cssHeight &&
    left.devicePixelRatio === right.devicePixelRatio &&
    left.renderScale === right.renderScale
  );
}

function scheduledProgramDriver(
  driver: PreparedProgramBackground,
  background: ProgramBackgroundDefinition,
  host: HTMLElement,
  platform: BackgroundPlatform,
  initialSize: ProgramCanvasSize,
  initialMotionAllowed: boolean,
  onLost: (error: Error) => void,
): PreparedBackground {
  let frame: number | undefined;
  let timer: number | undefined;
  let allowed = initialMotionAllowed;
  let schedulerActivated = false;
  let destroyed = false;
  let failed = false;
  let lastFrameTimestamp: number | undefined;
  let elapsedMilliseconds = 0;
  let lastDrawMilliseconds = 0;
  let frozenTime = 0;
  let size = initialSize;
  const fps = clamp(background.fps, 1, MAX_BACKGROUND_FPS);
  const interval = 1_000 / fps;

  const clearSchedule = () => {
    if (frame !== undefined) platform.cancelFrame(frame);
    if (timer !== undefined) clearPlatformTimer(platform, timer);
    frame = undefined;
    timer = undefined;
  };
  const fail = (error: unknown) => {
    if (failed || destroyed) return;
    failed = true;
    allowed = false;
    clearSchedule();
    onLost(error instanceof Error ? error : new Error(String(error)));
  };
  const draw = (timeSeconds: number): boolean => {
    try {
      driver.draw(timeSeconds);
      return true;
    } catch (error) {
      fail(error);
      return false;
    }
  };
  const request = () => {
    timer = undefined;
    if (frame === undefined && allowed) frame = platform.requestFrame(onFrame);
  };
  const schedule = () => {
    if (!allowed || frame !== undefined || timer !== undefined) return;
    const remaining = Math.max(
      0,
      interval - (elapsedMilliseconds - lastDrawMilliseconds),
    );
    if (remaining > LOW_FPS_TIMER_THRESHOLD_MILLISECONDS) {
      timer = setPlatformTimer(
        platform,
        request,
        Math.max(0, remaining - FRAME_BUDGET_MILLISECONDS),
      );
    } else {
      request();
    }
  };
  const onFrame = (timestamp: number) => {
    frame = undefined;
    if (!allowed) return;
    if (lastFrameTimestamp === undefined) {
      lastFrameTimestamp = timestamp;
      schedule();
      return;
    }
    elapsedMilliseconds += Math.max(0, timestamp - lastFrameTimestamp);
    lastFrameTimestamp = timestamp;
    if (elapsedMilliseconds - lastDrawMilliseconds >= interval) {
      frozenTime = elapsedMilliseconds / 1_000;
      draw(frozenTime);
      lastDrawMilliseconds = elapsedMilliseconds;
    }
    schedule();
  };
  const resize = () => {
    if (failed || destroyed) return;
    try {
      const next = programCanvasSize(background, host, platform);
      if (sameProgramSize(size, next)) return;
      size = next;
      driver.resize(next);
      // Canvas resizing clears its backing store. Repaint the last deterministic
      // frame even while animation is suspended by visibility or user motion.
      draw(frozenTime);
    } catch (error) {
      fail(error);
    }
  };
  return {
    element: driver.element,
    backend: driver.backend,
    activate: () => !failed && !destroyed && driver.activate(),
    commit: () => driver.commit(),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      allowed = false;
      clearSchedule();
      driver.destroy();
    },
    resize,
    setMotionAllowed(next) {
      if (failed || destroyed) return;
      const changed = allowed !== next;
      allowed = next;
      if (changed) {
        try {
          driver.setMotionAllowed(next);
        } catch (error) {
          fail(error);
          return;
        }
      }
      if (schedulerActivated && !changed) return;
      schedulerActivated = true;
      if (!allowed) {
        clearSchedule();
        lastFrameTimestamp = undefined;
        return;
      }
      request();
    },
  };
}

export class BackgroundEngine {
  private readonly platform: BackgroundPlatform;
  private readonly resizeObserver: BackgroundResizeObserver;
  private active: PreparedBackground | undefined;
  private pending: AbortController | undefined;
  private generation = 0;
  private destroyed = false;
  private pageActive = true;

  public constructor(
    private readonly sourceHost: HTMLElement,
    private readonly shadeElement: HTMLElement,
    platform?: BackgroundPlatform,
    private readonly onRuntimeError: (error: Error) => void = (error) => {
      console.error("Programmable background failed at runtime", error);
    },
  ) {
    this.platform = platform ?? browserPlatform(sourceHost);
    this.platform.visibilityTarget.addEventListener(
      "visibilitychange",
      this.onMotionEnvironmentChange,
    );
    this.platform.motionPreference.addEventListener(
      "change",
      this.onMotionEnvironmentChange,
    );
    this.platform.pageLifecycleTarget?.addEventListener("pagehide", this.onPageHide);
    this.platform.pageLifecycleTarget?.addEventListener("pageshow", this.onPageShow);
    this.resizeObserver = this.platform.createResizeObserver(() => {
      this.active?.resize();
    });
    this.resizeObserver.observe(sourceHost);
  }

  public async replace(
    background: ResolvedBackground,
    fallbackTheme: PublicTheme | string = "#070914",
  ): Promise<boolean> {
    if (this.destroyed) return false;
    const fallbackColor =
      typeof fallbackTheme === "string"
        ? fallbackTheme
        : fallbackTheme.background;
    const generation = ++this.generation;
    this.pending?.abort();
    const controller = new AbortController();
    this.pending = controller;
    let timedOut = false;
    const timeout = setPlatformTimer(this.platform, () => {
      timedOut = true;
      controller.abort();
    }, BACKGROUND_PREPARATION_TIMEOUT_MS);
    try {
      let candidate = await this.prepare(
        background,
        fallbackColor,
        typeof fallbackTheme === "string" ? undefined : fallbackTheme,
        controller.signal,
      );
      while (candidate.activate !== undefined && !candidate.activate()) {
        const prepareFallback = candidate.prepareFallback;
        candidate.destroy();
        if (prepareFallback === undefined) return false;
        candidate = await prepareFallback();
      }
      if (this.destroyed || controller.signal.aborted || generation !== this.generation) {
        candidate.destroy();
        return false;
      }
      const previous = this.active;
      if (candidate.commit === undefined) {
        this.sourceHost.append(candidate.element);
      } else {
        // A sandboxed iframe must be connected in order to prepare, and
        // detaching/reinserting it would replace its browsing context. Reveal
        // it in place. Superseded frames own a bounded, hidden teardown so
        // their dispose hook can acknowledge before the frame is detached.
        candidate.commit();
      }
      this.shadeElement.style.opacity = String(clamp(background.shade, 0, 1));
      this.sourceHost.dataset.backgroundKind = background.kind;
      this.sourceHost.dataset.backgroundBackend = candidate.backend;
      this.active = candidate;
      this.pending = undefined;
      candidate.resize();
      candidate.setMotionAllowed(this.motionAllowed());
      previous?.destroy();
      return true;
    } catch (error) {
      if (this.pending === controller) this.pending = undefined;
      if (timedOut) {
        throw new Error("Background preparation timed out.", { cause: error });
      }
      if (
        controller.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return false;
      }
      throw error;
    } finally {
      clearPlatformTimer(this.platform, timeout);
    }
  }

  /** Supersede detached media preparation without disturbing the live layer. */
  public cancelPending(): void {
    if (this.destroyed) return;
    this.generation += 1;
    this.pending?.abort();
    this.pending = undefined;
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation += 1;
    this.pending?.abort();
    this.pending = undefined;
    this.resizeObserver.disconnect();
    this.platform.visibilityTarget.removeEventListener(
      "visibilitychange",
      this.onMotionEnvironmentChange,
    );
    this.platform.motionPreference.removeEventListener(
      "change",
      this.onMotionEnvironmentChange,
    );
    this.platform.pageLifecycleTarget?.removeEventListener("pagehide", this.onPageHide);
    this.platform.pageLifecycleTarget?.removeEventListener("pageshow", this.onPageShow);
    this.active?.destroy();
    this.active = undefined;
  }

  private motionAllowed(): boolean {
    return (
      this.pageActive &&
      this.platform.isVisible() &&
      !this.platform.motionPreference.matches
    );
  }

  private readonly onMotionEnvironmentChange = (): void => {
    this.active?.setMotionAllowed(this.motionAllowed());
  };

  private readonly onPageHide = (event: Event): void => {
    this.pageActive = false;
    this.active?.setMotionAllowed(false);
    if (!(event as PageTransitionEvent).persisted) this.destroy();
  };

  private readonly onPageShow = (): void => {
    if (this.destroyed) return;
    this.pageActive = true;
    this.active?.setMotionAllowed(this.motionAllowed());
  };

  private async prepare(
    background: ResolvedBackground,
    fallbackColor: string,
    theme: PublicTheme | undefined,
    signal: AbortSignal,
  ): Promise<PreparedBackground> {
    switch (background.kind) {
      case "solid":
        return solidDriver(background.color, this.platform);
      case "image":
        return imageDriver(background, this.platform, signal);
      case "video":
        return this.prepareVideo(background, fallbackColor, signal);
      case "program":
        if (theme === undefined) {
          throw new Error("A programmable background requires its resolved theme.");
        }
        return this.prepareProgram(background, fallbackColor, theme, signal);
    }
  }

  private async prepareVideo(
    background: Extract<ResolvedBackground, { kind: "video" }>,
    fallbackColor: string,
    signal: AbortSignal,
  ): Promise<PreparedBackground> {
    let prepared: PreparedBackground | undefined;
    let invalidBeforeActivation = false;
    let activated = false;
    const onInvalidDimensions = () => {
      const failed = prepared;
      if (failed === undefined || !activated) {
        invalidBeforeActivation = true;
        return;
      }
      this.fallbackToSolid(failed, fallbackColor);
    };
    const video = await videoDriver(
      background,
      this.platform,
      signal,
      onInvalidDimensions,
    );
    prepared = {
      element: video.element,
      backend: video.backend,
      activate: () => {
        activated = true;
        return !invalidBeforeActivation;
      },
      prepareFallback: async () => solidDriver(fallbackColor, this.platform),
      destroy: () => video.destroy(),
      resize: () => video.resize(),
      setMotionAllowed: (allowed) => video.setMotionAllowed(allowed),
    };
    return prepared;
  }

  private async prepareProgram(
    background: ProgramBackground,
    fallbackColor: string,
    theme: PublicTheme,
    signal: AbortSignal,
  ): Promise<PreparedBackground> {
    let prepared: PreparedBackground | undefined;
    let failedBeforeActivation = false;
    let activated = false;
    let runtimeFailureReported = false;
    const onLost = (error: Error) => {
      const failed = prepared;
      if (failed === undefined || !activated) {
        failedBeforeActivation = true;
        return;
      }
      if (
        !runtimeFailureReported &&
        this.fallbackToSolid(failed, fallbackColor)
      ) {
        runtimeFailureReported = true;
        try {
          this.onRuntimeError(error);
        } catch (reportingError) {
          console.error("Programmable background error reporting failed", reportingError);
        }
      }
    };
    const initialSize = programCanvasSize(background, this.sourceHost, this.platform);
    const initialMotionAllowed = this.motionAllowed();
    const program = await prepareProgramBackground(
      background,
      theme,
      this.sourceHost,
      initialSize,
      initialMotionAllowed,
      this.platform,
      signal,
      onLost,
    );
    const scheduled = scheduledProgramDriver(
      program,
      background,
      this.sourceHost,
      this.platform,
      initialSize,
      initialMotionAllowed,
      onLost,
    );
    prepared = {
      element: scheduled.element,
      backend: scheduled.backend,
      activate: () => {
        activated = true;
        return !failedBeforeActivation && (scheduled.activate?.() ?? true);
      },
      commit: () => scheduled.commit?.(),
      prepareFallback: async () => solidDriver(fallbackColor, this.platform),
      destroy: () => scheduled.destroy(),
      resize: () => scheduled.resize(),
      setMotionAllowed: (allowed) => scheduled.setMotionAllowed(allowed),
    };
    return prepared;
  }

  private fallbackToSolid(failed: PreparedBackground, color: string): boolean {
    if (this.destroyed || this.active !== failed) return false;
    const fallback = solidDriver(color, this.platform);
    this.sourceHost.append(fallback.element);
    this.sourceHost.dataset.backgroundBackend = fallback.backend;
    this.active = fallback;
    fallback.resize();
    fallback.setMotionAllowed(this.motionAllowed());
    failed.destroy();
    return true;
  }
}
