import { spawn, type IDisposable, type IPty } from "node-pty";
import WebSocket, { type RawData } from "ws";
import type { PtyLaunchConfig } from "./pty-config.js";
import {
  parseClientControl,
  serializeServerControl,
  type ServerControl,
  type TerminalSize,
} from "./protocol.js";
import { ImageUploadError, SessionImageStore } from "./session-images.js";

const MAX_BUFFERED_OUTPUT_BYTES = 4 * 1024 * 1024;
const PAUSE_UNACKNOWLEDGED_OUTPUT_BYTES = 64 * 1024;
const RESUME_UNACKNOWLEDGED_OUTPUT_BYTES = 16 * 1024;
const FORCE_KILL_DELAY_MS = 750;
const EXIT_OBSERVATION_DELAY_MS = 250;
const IMAGE_UPLOAD_IDLE_TIMEOUT_MS = 15_000;

type PtyOutput = string | Buffer;

export type OutputFlowAction = "pause" | "resume" | undefined;

export function outputFlowAction(
  unacknowledgedBytes: number,
  paused: boolean,
): OutputFlowAction {
  if (paused) {
    return unacknowledgedBytes <= RESUME_UNACKNOWLEDGED_OUTPUT_BYTES
      ? "resume"
      : undefined;
  }
  return unacknowledgedBytes >= PAUSE_UNACKNOWLEDGED_OUTPUT_BYTES
    ? "pause"
    : undefined;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown terminal error.";
}

export function sendServerControl(
  socket: WebSocket,
  control: ServerControl,
): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(serializeServerControl(control));
  }
}

export class TerminalSession {
  readonly #socket: WebSocket;
  readonly #launchConfig: PtyLaunchConfig;
  readonly #initialSize: TerminalSize;
  readonly #onFinished: () => void;
  readonly #closed: Promise<void>;
  readonly #images: SessionImageStore;

  #pty: IPty | undefined;
  #dataListener: IDisposable | undefined;
  #exitListener: IDisposable | undefined;
  #forceKillTimer: NodeJS.Timeout | undefined;
  #exitObservationTimer: NodeJS.Timeout | undefined;
  #resolveClosed: (() => void) | undefined;
  #finished = false;
  #outputPaused = false;
  #ptyExited = false;
  #unacknowledgedOutputBytes = 0;
  #imageQueue = Promise.resolve();
  #imageUploadRequestId: string | undefined;
  #imageUploadTimer: NodeJS.Timeout | undefined;

  constructor(
    socket: WebSocket,
    launchConfig: PtyLaunchConfig,
    initialSize: TerminalSize,
    onFinished: () => void,
  ) {
    this.#socket = socket;
    this.#launchConfig = launchConfig;
    this.#initialSize = initialSize;
    this.#onFinished = onFinished;
    this.#images = new SessionImageStore();
    this.#closed = new Promise((resolve) => {
      this.#resolveClosed = resolve;
    });
  }

  start(): void {
    if (this.#finished || this.#pty) {
      return;
    }

    this.#socket.on("message", this.#handleMessage);
    this.#socket.once("close", this.#handleSocketClose);
    this.#socket.once("error", this.#handleSocketError);

    try {
      this.#pty = spawn(this.#launchConfig.command, this.#launchConfig.args, {
        name: "xterm-256color",
        cols: this.#initialSize.cols,
        rows: this.#initialSize.rows,
        cwd: this.#launchConfig.cwd,
        env: this.#launchConfig.env,
        encoding: null,
      });
    } catch (error) {
      sendServerControl(this.#socket, {
        type: "error",
        code: "spawn-failed",
        message: `Unable to start terminal: ${errorMessage(error)}`,
      });
      this.#socket.close(1011, "terminal failed to start");
      this.#finish();
      return;
    }

    // node-pty returns Buffer chunks when `encoding` is null, although its public
    // event type currently declares only strings.
    const onData = this.#pty.onData as unknown as (
      listener: (data: PtyOutput) => void,
    ) => IDisposable;
    this.#dataListener = onData(this.#handlePtyData);
    this.#exitListener = this.#pty.onExit(this.#handlePtyExit);

    sendServerControl(this.#socket, {
      type: "ready",
      pid: this.#pty.pid,
      shell: this.#launchConfig.command,
      cols: this.#initialSize.cols,
      rows: this.#initialSize.rows,
    });
  }

  close(): Promise<void> {
    if (this.#finished) {
      return this.#closed;
    }

    if (this.#socket.readyState === WebSocket.OPEN) {
      this.#socket.close(1001, "server shutting down");
    }
    this.#stopPty();
    return this.#closed;
  }

  readonly #handleMessage = (data: RawData, isBinary: boolean): void => {
    const ptyProcess = this.#pty;
    if (!ptyProcess || this.#ptyExited || this.#finished) {
      return;
    }

    if (isBinary) {
      try {
        ptyProcess.write(rawDataToBuffer(data));
      } catch {
        this.#stopPty();
      }
      return;
    }

    const parsed = parseClientControl(rawDataToBuffer(data).toString("utf8"));
    if (!parsed.ok) {
      sendServerControl(this.#socket, {
        type: "error",
        code: "invalid-control",
        message: parsed.message,
      });
      return;
    }

    if (parsed.control.type === "output-ack") {
      this.#unacknowledgedOutputBytes = Math.max(
        0,
        this.#unacknowledgedOutputBytes - parsed.control.bytes,
      );
      this.#updateOutputFlow();
      return;
    }

    if (
      parsed.control.type === "image-upload-start" ||
      parsed.control.type === "image-upload-chunk" ||
      parsed.control.type === "image-upload-finish" ||
      parsed.control.type === "image-upload-cancel"
    ) {
      this.#imageQueue = this.#imageQueue
        .then(() => this.#handleImageUpload(parsed.control))
        .catch(() => undefined);
      return;
    }

    if (parsed.control.type !== "resize") return;

    try {
      ptyProcess.resize(parsed.control.cols, parsed.control.rows);
    } catch {
      sendServerControl(this.#socket, {
        type: "error",
        code: "invalid-control",
        message: "Terminal could not be resized.",
      });
    }
  };

  async #handleImageUpload(
    control: Extract<
      ReturnType<typeof parseClientControl>,
      { ok: true }
    >["control"],
  ): Promise<void> {
    if (this.#finished || !control.type.startsWith("image-upload-")) return;
    try {
      if (control.type === "image-upload-start") {
        await this.#images.start(
          control.requestId,
          control.mimeType,
          control.bytes,
        );
        sendServerControl(this.#socket, {
          type: "image-upload-accepted",
          requestId: control.requestId,
        });
        this.#armImageUploadTimeout(control.requestId);
        return;
      }
      if (control.type === "image-upload-chunk") {
        const bytes = await this.#images.append(
          control.requestId,
          control.offset,
          control.data,
        );
        sendServerControl(this.#socket, {
          type: "image-upload-ack",
          requestId: control.requestId,
          bytes,
        });
        this.#armImageUploadTimeout(control.requestId);
        return;
      }
      if (control.type === "image-upload-finish") {
        const path = await this.#images.finish(control.requestId);
        sendServerControl(this.#socket, {
          type: "image-upload-complete",
          requestId: control.requestId,
          path,
        });
        this.#clearImageUploadTimeout(control.requestId);
        return;
      }
      if (control.type === "image-upload-cancel") {
        await this.#images.cancel(control.requestId);
        this.#clearImageUploadTimeout(control.requestId);
      }
    } catch (error) {
      const uploadError =
        error instanceof ImageUploadError
          ? error
          : new ImageUploadError(
              "write-failed",
              "The clipboard image could not be saved.",
            );
      sendServerControl(this.#socket, {
        type: "image-upload-error",
        requestId:
          "requestId" in control && typeof control.requestId === "string"
            ? control.requestId
            : "",
        code: uploadError.code,
        message: uploadError.message,
      });
      this.#clearImageUploadTimeout(
        "requestId" in control && typeof control.requestId === "string"
          ? control.requestId
          : undefined,
      );
    }
  }

  #armImageUploadTimeout(requestId: string): void {
    if (this.#imageUploadTimer !== undefined) {
      clearTimeout(this.#imageUploadTimer);
    }
    this.#imageUploadRequestId = requestId;
    this.#imageUploadTimer = setTimeout(() => {
      this.#imageUploadTimer = undefined;
      if (this.#imageUploadRequestId !== requestId || this.#finished) return;
      this.#imageUploadRequestId = undefined;
      this.#imageQueue = this.#imageQueue
        .then(async () => {
          await this.#images.cancel(requestId);
          sendServerControl(this.#socket, {
            type: "image-upload-error",
            requestId,
            code: "upload-timeout",
            message: "Clipboard image paste timed out.",
          });
        })
        .catch(() => undefined);
    }, IMAGE_UPLOAD_IDLE_TIMEOUT_MS);
    this.#imageUploadTimer.unref();
  }

  #clearImageUploadTimeout(requestId?: string): void {
    if (
      requestId !== undefined &&
      this.#imageUploadRequestId !== undefined &&
      requestId !== this.#imageUploadRequestId
    ) {
      return;
    }
    if (this.#imageUploadTimer !== undefined) {
      clearTimeout(this.#imageUploadTimer);
      this.#imageUploadTimer = undefined;
    }
    this.#imageUploadRequestId = undefined;
  }

  readonly #handlePtyData = (data: PtyOutput): void => {
    if (this.#socket.readyState !== WebSocket.OPEN || this.#finished) {
      return;
    }

    if (this.#socket.bufferedAmount > MAX_BUFFERED_OUTPUT_BYTES) {
      sendServerControl(this.#socket, {
        type: "error",
        code: "output-overflow",
        message: "Terminal output exceeded the browser connection buffer.",
      });
      this.#socket.close(1013, "terminal output overflow");
      this.#stopPty();
      return;
    }

    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    this.#unacknowledgedOutputBytes += bytes.byteLength;
    this.#socket.send(bytes, { binary: true }, (error) => {
      if (error) {
        this.#stopPty();
      }
    });
    this.#updateOutputFlow();
  };

  #updateOutputFlow(): void {
    if (this.#finished || this.#ptyExited) return;
    const ptyProcess = this.#pty;
    if (!ptyProcess) return;

    const action = outputFlowAction(
      this.#unacknowledgedOutputBytes,
      this.#outputPaused,
    );
    if (action === "pause") {
      try {
        ptyProcess.pause();
        this.#outputPaused = true;
      } catch {
        this.#stopPty();
        return;
      }
    } else if (action === "resume") {
      this.#outputPaused = false;
      try {
        ptyProcess.resume();
      } catch {
        this.#stopPty();
      }
      return;
    }
  }

  readonly #handlePtyExit = (event: {
    exitCode: number;
    signal?: number;
  }): void => {
    this.#ptyExited = true;
    if (this.#forceKillTimer) {
      clearTimeout(this.#forceKillTimer);
      this.#forceKillTimer = undefined;
    }
    if (this.#exitObservationTimer) {
      clearTimeout(this.#exitObservationTimer);
      this.#exitObservationTimer = undefined;
    }

    const control: ServerControl = {
      type: "exit",
      exitCode: event.exitCode,
      ...(event.signal === undefined ? {} : { signal: event.signal }),
    };
    sendServerControl(this.#socket, control);
    if (this.#socket.readyState === WebSocket.OPEN) {
      this.#socket.close(1000, "terminal exited");
    }
    this.#finish();
  };

  readonly #handleSocketClose = (): void => {
    this.#stopPty();
  };

  readonly #handleSocketError = (): void => {
    this.#stopPty();
  };

  #stopPty(): void {
    if (this.#ptyExited || this.#finished) {
      return;
    }

    const ptyProcess = this.#pty;
    if (!ptyProcess) {
      this.#finish();
      return;
    }

    this.#dataListener?.dispose();
    this.#dataListener = undefined;
    this.#clearOutputFlow();

    try {
      ptyProcess.kill(process.platform === "win32" ? undefined : "SIGHUP");
    } catch {
      // The process may already have exited between the state check and signal.
    }

    if (!this.#forceKillTimer) {
      this.#forceKillTimer = setTimeout(() => {
        this.#forceKillTimer = undefined;
        try {
          ptyProcess.kill(process.platform === "win32" ? undefined : "SIGKILL");
        } catch {
          // A completed child needs no further cleanup.
        }

        // Prefer the PTY's onExit signal so process-tree teardown is observed,
        // but retain a final bound in case the native addon never reports it.
        if (!this.#finished) {
          this.#exitObservationTimer = setTimeout(
            () => this.#finish(),
            EXIT_OBSERVATION_DELAY_MS,
          );
          this.#exitObservationTimer.unref();
        }
      }, FORCE_KILL_DELAY_MS);
      this.#forceKillTimer.unref();
    }
  }

  #finish(): void {
    if (this.#finished) {
      return;
    }
    this.#finished = true;
    this.#clearImageUploadTimeout();
    this.#clearOutputFlow();

    if (this.#forceKillTimer) {
      clearTimeout(this.#forceKillTimer);
      this.#forceKillTimer = undefined;
    }
    if (this.#exitObservationTimer) {
      clearTimeout(this.#exitObservationTimer);
      this.#exitObservationTimer = undefined;
    }
    this.#dataListener?.dispose();
    this.#exitListener?.dispose();
    this.#dataListener = undefined;
    this.#exitListener = undefined;

    this.#socket.off("message", this.#handleMessage);
    this.#socket.off("close", this.#handleSocketClose);
    this.#socket.off("error", this.#handleSocketError);
    void this.#imageQueue
      .catch(() => undefined)
      .then(() => this.#images.close())
      .catch(() => undefined)
      .finally(() => {
        this.#onFinished();
        this.#resolveClosed?.();
        this.#resolveClosed = undefined;
      });
  }

  #clearOutputFlow(): void {
    this.#outputPaused = false;
    this.#unacknowledgedOutputBytes = 0;
  }
}
