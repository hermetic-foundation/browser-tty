import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { chmod, open, readFile, readlink, rm } from "node:fs/promises";
import { spawn, type IDisposable, type IPty } from "node-pty";
import WebSocket, { type RawData, WebSocketServer } from "ws";
import {
  decodeSequencedBytes,
  encodeSequencedBytes,
  SESSION_PROTOCOL_VERSION,
} from "../shared/session-protocol.js";
import {
  parseClientControl,
  serializeServerControl,
  type ClientControl,
  type ServerControl,
} from "./protocol.js";
import { ImageUploadError, SessionImageStore } from "./session-images.js";
import type { SessionWorkerConfig } from "./session-worker-config.js";
import { signalTerminalProcesses, terminalProcesses } from "./pty-processes.js";
import { watchSocketHealth } from "./socket-heartbeat.js";

const MAX_REPLAY_BYTES = 4 * 1024 * 1024;
const PAUSE_REPLAY_BYTES = 64 * 1024;
const RESUME_REPLAY_BYTES = 16 * 1024;
const FORCE_KILL_DELAY_MS = 750;
const ABANDONED_SESSION_MS = 30_000;
const IMAGE_UPLOAD_IDLE_TIMEOUT_MS = 15_000;
const WORKING_DIRECTORY_CHECK_INTERVAL_MS = 500;

type PtyOutput = string | Buffer;
interface ReplayChunk {
  readonly start: number;
  readonly bytes: Buffer;
}

function buffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function equalSecret(candidate: string | null, expected: string): boolean {
  const left = Buffer.from(candidate ?? "");
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function ptyWorkingDirectory(pid: number): Promise<string> {
  let foregroundPid = pid;
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    const foregroundProcessGroup = Number(fields[5]);
    if (Number.isSafeInteger(foregroundProcessGroup) && foregroundProcessGroup > 0) {
      foregroundPid = foregroundProcessGroup;
    }
  } catch {}
  try {
    return await readlink(`/proc/${foregroundPid}/cwd`);
  } catch (error) {
    if (foregroundPid === pid) throw error;
    return readlink(`/proc/${pid}/cwd`);
  }
}

export class SessionWorker {
  readonly #images = new SessionImageStore();
  readonly #closed: Promise<void>;
  #resolveClosed!: () => void;
  #pty: IPty | undefined;
  #dataListener: IDisposable | undefined;
  #exitListener: IDisposable | undefined;
  #gateway: WebSocket | undefined;
  #server = createServer();
  #webSockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  #replay: ReplayChunk[] = [];
  #replayHead = 0;
  #replayBytes = 0;
  #outputSequence = 0;
  #acknowledgedOutput = 0;
  #inputSequence = 0;
  #paused = false;
  #finished = false;
  #stopping = false;
  #forceKillTimer: NodeJS.Timeout | undefined;
  #abandonedTimer: NodeJS.Timeout | undefined;
  #imageQueue = Promise.resolve();
  #imageRequest: string | undefined;
  #imageTimer: NodeJS.Timeout | undefined;
  #workingDirectory: string | undefined;
  #workingDirectoryTimer: NodeJS.Timeout | undefined;

  public constructor(readonly config: SessionWorkerConfig) {
    this.#closed = new Promise((resolve) => (this.#resolveClosed = resolve));
  }

  public async start(): Promise<void> {
    try {
      this.#pty = spawn(this.config.launch.command, this.config.launch.args, {
        name: "xterm-256color",
        cols: this.config.size.cols,
        rows: this.config.size.rows,
        cwd: this.config.launch.cwd,
        env: this.config.launch.env,
        encoding: null,
      });
    } catch (error) {
      throw new Error(
        `Unable to start terminal: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
    const onData = this.#pty.onData as unknown as (
      listener: (data: PtyOutput) => void,
    ) => IDisposable;
    this.#dataListener = onData((data) => this.#onPtyData(data));
    this.#exitListener = this.#pty.onExit((event) => {
      this.#sendControl({
        type: "exit",
        exitCode: event.exitCode,
        ...(event.signal === undefined ? {} : { signal: event.signal }),
      });
      if (!this.#stopping) void this.#finish();
    });

    await rm(this.config.socketPath, { force: true });
    this.#server.on("request", (request, response) => {
      const authorization = request.headers.authorization;
      const capability = authorization?.startsWith("Bearer ")
        ? authorization.slice("Bearer ".length)
        : null;
      let url: URL;
      try {
        url = new URL(request.url ?? "", "http://worker");
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (
        request.method !== "GET" ||
        url.pathname !== "/cwd" ||
        url.searchParams.get("version") !== String(SESSION_PROTOCOL_VERSION) ||
        !equalSecret(capability, this.config.capability) ||
        this.#pty === undefined
      ) {
        response.writeHead(403).end();
        return;
      }
      void ptyWorkingDirectory(this.#pty.pid).then(
        (cwd) => {
          response.writeHead(200, {
            "Cache-Control": "no-store",
            "Content-Type": "application/json",
          });
          response.end(JSON.stringify({ cwd }));
        },
        () => response.writeHead(503).end(),
      );
    });
    this.#server.on("upgrade", (request, socket, head) => {
      let url: URL;
      try {
        url = new URL(request.url ?? "", "http://worker");
      } catch {
        socket.destroy();
        return;
      }
      if (
        url.pathname !== "/attach" ||
        url.searchParams.get("version") !== String(SESSION_PROTOCOL_VERSION) ||
        !this.#validAttachCapability(request.headers.authorization, url)
      ) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      this.#webSockets.handleUpgrade(request, socket, head, (webSocket) => {
        this.#webSockets.emit("connection", webSocket, request, url);
      });
    });
    this.#webSockets.on("connection", (socket: WebSocket, _request: unknown, url: URL) => {
      this.#attach(socket, url);
    });
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.config.socketPath, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
    await chmod(this.config.socketPath, 0o600);
    const metadata = open(`${this.config.directory}/worker.json`, "wx", 0o600);
    const handle = await metadata;
    try {
      await handle.writeFile(
        `${JSON.stringify({ version: SESSION_PROTOCOL_VERSION, sessionId: this.config.sessionId, pid: process.pid })}\n`,
      );
    } finally {
      await handle.close();
    }

    this.#armAbandonedTimer();
  }

  public wait(): Promise<void> {
    return this.#closed;
  }

  public terminate(): Promise<void> {
    this.#stopPty();
    return this.#closed;
  }

  #validAttachCapability(
    authorization: string | undefined,
    url: URL,
  ): boolean {
    const headerCapability = authorization?.startsWith("Bearer ")
      ? authorization.slice(7)
      : null;
    const legacyCapabilities = url.searchParams.getAll("capability");
    if (headerCapability !== null) {
      return legacyCapabilities.length === 0 &&
        equalSecret(headerCapability, this.config.capability);
    }
    // Compatibility for an older gateway reconnecting after a declarative
    // rollback. New gateways never put this worker capability in their URL.
    return legacyCapabilities.length === 1 &&
      equalSecret(legacyCapabilities[0]!, this.config.capability);
  }

  #attach(socket: WebSocket, url: URL): void {
    if (this.#finished || this.#stopping) {
      socket.close(1011, "terminal unavailable");
      return;
    }
    if (!this.#pty) return;
    const outputAck = Number(url.searchParams.get("outputAck"));
    const inputSequence = Number(url.searchParams.get("inputSequence"));
    if (
      !Number.isSafeInteger(outputAck) || outputAck < this.#replayStart() || outputAck > this.#outputSequence ||
      !Number.isSafeInteger(inputSequence) || inputSequence < 0 || inputSequence > this.#inputSequence
    ) {
      socket.close(1008, "resume sequence unavailable");
      return;
    }
    this.#gateway?.close(1012, "superseded by replacement gateway");
    this.#gateway = socket;
    watchSocketHealth(socket);
    this.#clearAbandonedTimer();
    this.#acknowledgeOutput(outputAck);
    socket.on("message", (data, binary) => this.#onGatewayMessage(socket, data, binary));
    socket.once("close", () => {
      if (this.#gateway === socket) {
        this.#gateway = undefined;
        this.#armAbandonedTimer();
      }
    });
    socket.once("error", () => socket.close());
    this.#sendControl({
      type: "ready",
      pid: this.#pty.pid,
      shell: this.config.launch.command,
      ...(this.config.launch.env.HOME === undefined
        ? {}
        : { home: this.config.launch.env.HOME }),
      cols: this.config.size.cols,
      rows: this.config.size.rows,
      protocol: SESSION_PROTOCOL_VERSION,
      sessionId: this.config.sessionId,
      sessionCapability: this.config.capability,
      outputSequence: this.#outputSequence,
      inputSequence: this.#inputSequence,
    });
    void this.#publishWorkingDirectory(true);
    for (let index = this.#replayHead; index < this.#replay.length; index += 1) {
      const chunk = this.#replay[index];
      if (chunk === undefined) continue;
      const offset = Math.max(outputAck - chunk.start, 0);
      if (offset < chunk.bytes.byteLength) {
        socket.send(encodeSequencedBytes(chunk.start + offset, chunk.bytes.subarray(offset)));
      }
    }
  }

  #onGatewayMessage(socket: WebSocket, data: RawData, binary: boolean): void {
    if (socket !== this.#gateway || this.#finished || !this.#pty) return;
    if (binary) {
      const decoded = decodeSequencedBytes(buffer(data));
      if (decoded === null || decoded.sequence > this.#inputSequence) {
        socket.close(1008, "invalid input sequence");
        return;
      }
      const duplicate = this.#inputSequence - decoded.sequence;
      if (duplicate < decoded.payload.byteLength) {
        const fresh = decoded.payload.subarray(Math.max(duplicate, 0));
        try {
          this.#pty.write(Buffer.from(fresh));
          this.#inputSequence += fresh.byteLength;
          if (fresh.includes(0x0a) || fresh.includes(0x0d)) {
            this.#scheduleWorkingDirectory();
          }
        } catch {
          this.#stopPty();
          return;
        }
      }
      this.#sendJson({ type: "input-ack", sequence: this.#inputSequence });
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(buffer(data).toString("utf8"));
    } catch {
      raw = undefined;
    }
    if (
      typeof raw === "object" && raw !== null &&
      (raw as { type?: unknown }).type === "worker-terminate"
    ) {
      this.#stopPty();
      return;
    }
    const parsed = parseClientControl(buffer(data).toString("utf8"));
    if (!parsed.ok) {
      this.#sendControl({ type: "error", code: "invalid-control", message: parsed.message });
      return;
    }
    this.#handleControl(parsed.control);
  }

  #handleControl(control: ClientControl): void {
    if (control.type === "output-ack") {
      this.#acknowledgeOutput(control.sequence ?? this.#acknowledgedOutput + control.bytes);
      return;
    }
    if (control.type === "resize") {
      try {
        this.#pty?.resize(control.cols, control.rows);
      } catch {
        this.#sendControl({ type: "error", code: "invalid-control", message: "Terminal could not be resized." });
      }
      return;
    }
    this.#imageQueue = this.#imageQueue.then(() => this.#handleImage(control)).catch(() => undefined);
  }

  async #handleImage(control: ClientControl): Promise<void> {
    if (
      control.type !== "image-upload-start" &&
      control.type !== "image-upload-chunk" &&
      control.type !== "image-upload-finish" &&
      control.type !== "image-upload-cancel"
    ) return;
    const requestId = control.requestId;
    try {
      if (control.type === "image-upload-start") {
        await this.#images.start(requestId, control.mimeType, control.bytes);
        this.#sendJson({ type: "image-upload-accepted", requestId });
        this.#armImageTimer(requestId);
      } else if (control.type === "image-upload-chunk") {
        const bytes = await this.#images.append(requestId, control.offset, control.data);
        this.#sendJson({ type: "image-upload-ack", requestId, bytes });
        this.#armImageTimer(requestId);
      } else if (control.type === "image-upload-finish") {
        const path = await this.#images.finish(requestId);
        this.#sendJson({ type: "image-upload-complete", requestId, path });
        this.#clearImageTimer();
      } else {
        await this.#images.cancel(requestId);
        this.#clearImageTimer();
      }
    } catch (error) {
      const upload = error instanceof ImageUploadError
        ? error
        : new ImageUploadError("write-failed", "The clipboard image could not be saved.");
      this.#sendJson({ type: "image-upload-error", requestId, code: upload.code, message: upload.message });
      this.#clearImageTimer();
    }
  }

  #onPtyData(data: PtyOutput): void {
    if (this.#finished) return;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const chunk = { start: this.#outputSequence, bytes };
    this.#outputSequence += bytes.byteLength;
    this.#replay.push(chunk);
    this.#replayBytes += bytes.byteLength;
    if (this.#gateway?.readyState === WebSocket.OPEN) {
      this.#gateway.send(encodeSequencedBytes(chunk.start, bytes));
    }
    this.#scheduleWorkingDirectory();
    if (this.#replayBytes >= MAX_REPLAY_BYTES || this.#unacknowledgedBytes() >= PAUSE_REPLAY_BYTES) {
      if (!this.#paused) {
        this.#pty?.pause();
        this.#paused = true;
      }
    }
  }

  #acknowledgeOutput(sequence: number): void {
    if (!Number.isSafeInteger(sequence) || sequence < this.#acknowledgedOutput || sequence > this.#outputSequence) return;
    this.#acknowledgedOutput = sequence;
    while (
      this.#replay[this.#replayHead] &&
      this.#replay[this.#replayHead]!.start + this.#replay[this.#replayHead]!.bytes.byteLength <= sequence
    ) {
      this.#replayBytes -= this.#replay[this.#replayHead]!.bytes.byteLength;
      this.#replayHead += 1;
    }
    const first = this.#replay[this.#replayHead];
    if (first && sequence > first.start) {
      const consumed = sequence - first.start;
      this.#replay[this.#replayHead] = { start: sequence, bytes: first.bytes.subarray(consumed) };
      this.#replayBytes -= consumed;
    }
    if (
      this.#replayHead >= 1024 &&
      this.#replayHead * 2 >= this.#replay.length
    ) {
      this.#replay = this.#replay.slice(this.#replayHead);
      this.#replayHead = 0;
    }
    if (this.#paused && this.#unacknowledgedBytes() <= RESUME_REPLAY_BYTES) {
      this.#paused = false;
      this.#pty?.resume();
    }
  }

  #unacknowledgedBytes(): number {
    return this.#outputSequence - this.#acknowledgedOutput;
  }

  #replayStart(): number {
    return this.#replay[this.#replayHead]?.start ?? this.#outputSequence;
  }

  #sendControl(control: ServerControl): void {
    this.#sendJson(control);
  }

  #sendJson(control: object): void {
    if (this.#gateway?.readyState === WebSocket.OPEN) {
      this.#gateway.send(JSON.stringify(control));
    }
  }

  #scheduleWorkingDirectory(): void {
    if (this.#finished || this.#workingDirectoryTimer !== undefined) return;
    this.#workingDirectoryTimer = setTimeout(() => {
      this.#workingDirectoryTimer = undefined;
      void this.#publishWorkingDirectory(false);
    }, WORKING_DIRECTORY_CHECK_INTERVAL_MS);
    this.#workingDirectoryTimer.unref();
  }

  async #publishWorkingDirectory(force: boolean): Promise<void> {
    if (this.#finished || this.#pty === undefined) return;
    try {
      const cwd = await ptyWorkingDirectory(this.#pty.pid);
      if (!force && cwd === this.#workingDirectory) return;
      this.#workingDirectory = cwd;
      this.#sendControl({ type: "working-directory", cwd });
    } catch {
      // A foreground process can exit while /proc is being inspected. The
      // next PTY event or gateway attachment will retry without disrupting it.
    }
  }

  #armImageTimer(requestId: string): void {
    this.#clearImageTimer();
    this.#imageRequest = requestId;
    this.#imageTimer = setTimeout(() => {
      this.#imageTimer = undefined;
      this.#imageRequest = undefined;
      this.#imageQueue = this.#imageQueue.then(async () => {
        await this.#images.cancel(requestId);
        this.#sendJson({ type: "image-upload-error", requestId, code: "upload-timeout", message: "Clipboard image paste timed out." });
      }).catch(() => undefined);
    }, IMAGE_UPLOAD_IDLE_TIMEOUT_MS);
    this.#imageTimer.unref();
  }

  #clearImageTimer(): void {
    if (this.#imageTimer) clearTimeout(this.#imageTimer);
    this.#imageTimer = undefined;
    this.#imageRequest = undefined;
  }

  #armAbandonedTimer(): void {
    if (this.#finished || this.#stopping || this.#gateway || this.#abandonedTimer) return;
    this.#abandonedTimer = setTimeout(() => this.#stopPty(), ABANDONED_SESSION_MS);
    this.#abandonedTimer.unref();
  }

  #clearAbandonedTimer(): void {
    if (this.#abandonedTimer) clearTimeout(this.#abandonedTimer);
    this.#abandonedTimer = undefined;
  }

  #stopPty(): void {
    if (this.#finished || this.#stopping || !this.#pty) return;
    this.#stopping = true;
    const processes = terminalProcesses(this.#pty.pid);
    signalTerminalProcesses(processes, "SIGHUP");
    if (processes.length === 0) {
      try { this.#pty.kill(process.platform === "win32" ? undefined : "SIGHUP"); } catch {}
    }
    this.#forceKillTimer ??= setTimeout(() => {
      signalTerminalProcesses(processes, "SIGKILL");
      if (processes.length === 0) {
        try { this.#pty?.kill(process.platform === "win32" ? undefined : "SIGKILL"); } catch {}
      }
      void this.#finish();
    }, FORCE_KILL_DELAY_MS);
    this.#forceKillTimer.unref();
  }

  async #finish(): Promise<void> {
    if (this.#finished) return;
    this.#finished = true;
    this.#clearAbandonedTimer();
    this.#clearImageTimer();
    if (this.#workingDirectoryTimer !== undefined) {
      clearTimeout(this.#workingDirectoryTimer);
      this.#workingDirectoryTimer = undefined;
    }
    if (this.#forceKillTimer) clearTimeout(this.#forceKillTimer);
    this.#dataListener?.dispose();
    this.#exitListener?.dispose();
    for (const socket of this.#webSockets.clients) {
      socket.close(1000, "terminal exited");
      const closeTimer = setTimeout(() => socket.terminate(), 500);
      closeTimer.unref();
      socket.once("close", () => clearTimeout(closeTimer));
    }
    this.#webSockets.close();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await this.#imageQueue.catch(() => undefined);
    await this.#images.close().catch(() => undefined);
    await rm(this.config.socketPath, { force: true });
    await rm(this.config.directory, { recursive: true, force: true });
    this.#resolveClosed();
  }
}
