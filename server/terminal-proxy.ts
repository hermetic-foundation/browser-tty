import { fork, spawn } from "node:child_process";
import { access, lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { type RawData } from "ws";
import {
  decodeSequencedBytes,
  encodeSequencedBytes,
  SESSION_CAPABILITY_PATTERN,
  SESSION_ID_PATTERN,
  SESSION_PROTOCOL_VERSION,
} from "../shared/session-protocol.js";
import type { PtyLaunchConfig } from "./pty-config.js";
import type { TerminalSize } from "./protocol.js";
import { watchSocketHealth } from "./socket-heartbeat.js";
import {
  createSessionWorkerConfig,
  ensurePrivateSessionDirectory,
  sessionIpcDirectory,
} from "./session-worker-config.js";

const START_TIMEOUT_MS = 10_000;
const MAX_PENDING_BYTES = 1024 * 1024;
const MAX_COALESCED_OUTPUT_BYTES = 64 * 1024;

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function numberParameter(
  parameters: URLSearchParams,
  name: string,
): number | null {
  const raw = parameters.get(name);
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

async function launchWorker(configPath: string): Promise<void> {
  const launcher = process.env.BROWSER_TTY_WORKER_LAUNCHER;
  if (launcher) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(launcher, [configPath], { stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0
          ? resolve()
          : reject(
              new Error(
                `Worker launcher exited ${code ?? "without a status"}.`,
              ),
            ),
      );
    });
    return;
  }
  const workerEntry = fileURLToPath(
    new URL("./worker-main.js", import.meta.url),
  );
  const child = fork(workerEntry, [configPath], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

async function waitForSocket(path: string): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const status = await lstat(path);
      if (
        status.isSocket() &&
        !status.isSymbolicLink() &&
        status.uid === process.getuid?.()
      )
        return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Session worker did not publish its socket in time.");
}

export class TerminalProxy {
  readonly #browser: WebSocket;
  readonly #protocol2: boolean;
  readonly #onFinished: () => void;
  #worker: WebSocket | undefined;
  #pending: Array<{ data: Buffer; binary: boolean }> = [];
  #pendingBytes = 0;
  #finished = false;
  #gatewayClosing = false;
  #terminateOnWorkerOpen = false;
  #legacyInputSequence = 0;
  #legacyOutputSequence = 0;
  #outputStart: number | undefined;
  #outputChunks: Buffer[] = [];
  #outputBytes = 0;
  #outputTimer: NodeJS.Immediate | undefined;
  #stopHeartbeat: () => void;

  private constructor(
    browser: WebSocket,
    protocol2: boolean,
    onFinished: () => void,
  ) {
    this.#browser = browser;
    this.#protocol2 = protocol2;
    this.#onFinished = onFinished;
    browser.on("message", (data, binary) =>
      this.#onBrowserMessage(data, binary),
    );
    this.#stopHeartbeat = watchSocketHealth(browser);
    browser.once("close", () => {
      const worker = this.#worker;
      // The worker owns the reconnect deadline, including across gateway exits.
      worker?.close(this.#gatewayClosing ? 1001 : 1000);
      this.#finish();
    });
    browser.once("error", () => browser.close());
  }

  public static async create(
    browser: WebSocket,
    parameters: URLSearchParams,
    runtimeDirectory: string,
    launch: PtyLaunchConfig,
    size: TerminalSize,
    onFinished: () => void,
    resumeCapability: string | null = null,
    legacyWorkerAuth = false,
  ): Promise<TerminalProxy> {
    const protocol2 =
      parameters.get("protocol") === String(SESSION_PROTOCOL_VERSION);
    const proxy = new TerminalProxy(browser, protocol2, onFinished);
    let sessionId = parameters.get("sessionId");
    let capability = resumeCapability;
    let outputAck = numberParameter(parameters, "outputSequence") ?? 0;
    let inputSequence = numberParameter(parameters, "inputSequence") ?? 0;

    if (!protocol2) {
      sessionId = null;
      capability = null;
      outputAck = 0;
      inputSequence = 0;
    }
    const resumingSession = sessionId !== null || capability !== null;

    let socketPath: string;
    if (sessionId === null && capability === null) {
      const created = await createSessionWorkerConfig(
        runtimeDirectory,
        launch,
        size,
      );
      sessionId = created.config.sessionId;
      capability = created.config.capability;
      socketPath = created.config.socketPath;
      try {
        await launchWorker(created.path);
        await waitForSocket(socketPath);
      } catch (error) {
        await rm(socketPath, { force: true });
        await rm(created.config.directory, { recursive: true, force: true });
        throw error;
      }
    } else {
      if (
        sessionId === null ||
        !SESSION_ID_PATTERN.test(sessionId) ||
        capability === null ||
        !SESSION_CAPABILITY_PATTERN.test(capability)
      ) {
        throw new Error("Session resume credentials are invalid.");
      }
      const ipcDirectory = sessionIpcDirectory();
      await ensurePrivateSessionDirectory(ipcDirectory);
      socketPath = join(ipcDirectory, `${sessionId}.sock`);
      await access(socketPath);
    }

    proxy.#connectWorker(
      socketPath,
      capability,
      outputAck,
      inputSequence,
      legacyWorkerAuth,
      resumingSession && !legacyWorkerAuth,
    );
    return proxy;
  }

  public closeForGatewayReplacement(terminateSession = false): void {
    this.#gatewayClosing = true;
    this.#terminateOnWorkerOpen = terminateSession;
    if (terminateSession && this.#worker?.readyState === WebSocket.OPEN) {
      this.#worker.send(JSON.stringify({ type: "worker-terminate" }));
    }
    if (this.#browser.readyState === WebSocket.OPEN) {
      this.#browser.close(1012, "gateway restarting");
    }
    this.#worker?.close(1001, "gateway restarting");
  }

  #connectWorker(
    socketPath: string,
    capability: string,
    outputAck: number,
    inputSequence: number,
    legacyAuth: boolean,
    allowLegacyFallback: boolean,
  ): void {
    const query = new URLSearchParams({
      version: String(SESSION_PROTOCOL_VERSION),
      outputAck: String(outputAck),
      inputSequence: String(inputSequence),
      ...(legacyAuth ? { capability } : {}),
    });
    // Pages loaded before the header-credential upgrade still reconnect with
    // their query credential. Their workers use the same legacy transport, so
    // preserve it only for that already-exposed compatibility path.
    const worker = new WebSocket(
      `ws+unix://${socketPath}:/attach?${query}`,
      legacyAuth
        ? undefined
        : { headers: { Authorization: `Bearer ${capability}` } },
    );
    worker.binaryType = "nodebuffer";
    this.#worker = worker;
    this.#legacyInputSequence = inputSequence;
    this.#legacyOutputSequence = outputAck;

    worker.once("open", () => {
      if (this.#finished || this.#gatewayClosing) {
        if (this.#terminateOnWorkerOpen) {
          worker.send(JSON.stringify({ type: "worker-terminate" }));
        }
        worker.close(1000);
        return;
      }
      for (const message of this.#pending.splice(0)) {
        this.#sendBrowserMessageToWorker(message.data, message.binary);
      }
      this.#pendingBytes = 0;
    });
    worker.on("message", (data, binary) => this.#onWorkerMessage(data, binary));
    worker.once("unexpected-response", (_request, response) => {
      if (
        allowLegacyFallback &&
        !this.#finished &&
        !this.#gatewayClosing &&
        response.statusCode === 403
      ) {
        response.resume();
        worker.removeAllListeners();
        worker.once("error", () => undefined);
        try { worker.terminate(); } catch {}
        this.#connectWorker(
          socketPath,
          capability,
          outputAck,
          inputSequence,
          true,
          false,
        );
        return;
      }
      response.resume();
      if (this.#browser.readyState === WebSocket.OPEN)
        this.#browser.close(1008, "session resume rejected");
      this.#finish();
    });
    worker.once("error", () => {
      if (this.#browser.readyState === WebSocket.OPEN)
        this.#browser.close(1011, "session worker unavailable");
    });
    worker.once("close", (code) => {
      this.#flushWorkerOutput();
      if (this.#browser.readyState === WebSocket.OPEN) {
        this.#browser.close(
          code === 1000 ? 1000 : 1011,
          code === 1000 ? "terminal ended" : "session worker disconnected",
        );
      }
      this.#finish();
    });
  }

  #onBrowserMessage(data: RawData, binary: boolean): void {
    if (this.#finished) return;
    const bytes = toBuffer(data);
    if (!binary && this.#acknowledgeHeartbeat(bytes)) return;
    if (this.#worker?.readyState === WebSocket.OPEN) {
      this.#sendBrowserMessageToWorker(bytes, binary);
      return;
    }
    if (this.#pendingBytes + bytes.byteLength > MAX_PENDING_BYTES) {
      this.#browser.close(1013, "session input overflow");
      return;
    }
    this.#pending.push({ data: bytes, binary });
    this.#pendingBytes += bytes.byteLength;
  }

  #acknowledgeHeartbeat(data: Buffer): boolean {
    try {
      const control = JSON.parse(data.toString()) as {
        type?: unknown;
        nonce?: unknown;
      };
      if (
        control.type !== "heartbeat" ||
        !Number.isSafeInteger(control.nonce) ||
        (control.nonce as number) < 0
      ) {
        return false;
      }
      if (this.#browser.readyState === WebSocket.OPEN) {
        this.#browser.send(
          JSON.stringify({ type: "heartbeat-ack", nonce: control.nonce }),
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  #sendBrowserMessageToWorker(data: Buffer, binary: boolean): void {
    if (!this.#worker || this.#worker.readyState !== WebSocket.OPEN) return;
    if (binary && !this.#protocol2) {
      this.#worker.send(encodeSequencedBytes(this.#legacyInputSequence, data));
      this.#legacyInputSequence += data.byteLength;
      return;
    }
    if (!binary && !this.#protocol2) {
      try {
        const control = JSON.parse(data.toString()) as {
          type?: string;
          bytes?: number;
        };
        if (
          control.type === "output-ack" &&
          typeof control.bytes === "number"
        ) {
          this.#legacyOutputSequence += control.bytes;
          this.#worker.send(
            JSON.stringify({
              ...control,
              sequence: this.#legacyOutputSequence,
            }),
          );
          return;
        }
      } catch {}
    }
    this.#worker.send(data, { binary });
  }

  #onWorkerMessage(data: RawData, binary: boolean): void {
    if (this.#finished || this.#browser.readyState !== WebSocket.OPEN) return;
    const bytes = toBuffer(data);
    if (binary && this.#protocol2) {
      const decoded = decodeSequencedBytes(bytes);
      if (decoded === null) {
        this.#browser.close(1011, "invalid worker output");
        return;
      }
      if (
        this.#outputStart !== undefined &&
        (decoded.sequence !== this.#outputStart + this.#outputBytes ||
          this.#outputBytes + decoded.payload.byteLength >
            MAX_COALESCED_OUTPUT_BYTES)
      ) {
        this.#flushWorkerOutput();
      }
      this.#outputStart ??= decoded.sequence;
      this.#outputChunks.push(Buffer.from(decoded.payload));
      this.#outputBytes += decoded.payload.byteLength;
      if (this.#outputBytes >= MAX_COALESCED_OUTPUT_BYTES) {
        this.#flushWorkerOutput();
      } else if (this.#outputTimer === undefined) {
        this.#outputTimer = setImmediate(() => this.#flushWorkerOutput());
        this.#outputTimer.unref();
      }
      return;
    }
    this.#flushWorkerOutput();
    if (binary && !this.#protocol2) {
      const decoded = decodeSequencedBytes(bytes);
      if (decoded === null) {
        this.#browser.close(1011, "invalid worker output");
        return;
      }
      this.#browser.send(decoded.payload);
      return;
    }
    if (!binary && !this.#protocol2) {
      try {
        const control = JSON.parse(bytes.toString()) as { type?: string };
        if (control.type === "input-ack") return;
      } catch {}
    }
    this.#browser.send(bytes, { binary });
  }

  #flushWorkerOutput(): void {
    if (this.#outputTimer !== undefined) clearImmediate(this.#outputTimer);
    this.#outputTimer = undefined;
    const start = this.#outputStart;
    if (start === undefined || this.#outputBytes === 0) return;
    const payload =
      this.#outputChunks.length === 1
        ? this.#outputChunks[0]!
        : Buffer.concat(this.#outputChunks, this.#outputBytes);
    this.#outputStart = undefined;
    this.#outputChunks = [];
    this.#outputBytes = 0;
    if (this.#browser.readyState === WebSocket.OPEN) {
      this.#browser.send(encodeSequencedBytes(start, payload));
    }
  }

  #finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#stopHeartbeat();
    if (this.#outputTimer !== undefined) clearImmediate(this.#outputTimer);
    this.#pending = [];
    this.#onFinished();
  }
}
