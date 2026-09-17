import {
  NEW_SESSION_LAUNCH_PATTERN,
  NEW_SESSION_LAUNCH_QUERY_KEY,
} from "../../shared/new-session-ticket.js";
import {
  REMOTE_LAUNCH_CAPABILITY_PATTERN,
  REMOTE_LAUNCH_QUERY_KEY,
} from "../../shared/remote-access.js";
import {
  IMAGE_UPLOAD_CHUNK_BYTES,
  MAX_IMAGE_UPLOAD_BYTES,
  isSupportedImageMimeType,
} from "../../shared/image-upload.js";
import {
  decodeSequencedBytes,
  encodeSequencedBytes,
  SESSION_CAPABILITY_PATTERN,
  SESSION_ID_PATTERN,
  SESSION_PROTOCOL_VERSION,
  SESSION_RESUME_PROTOCOL_PREFIX,
  TERMINAL_PROTOCOL_ERROR_CLOSE_CODE,
  TERMINAL_RECONNECT_CLOSE_CODE,
} from "../../shared/session-protocol.js";

export type ConnectionState =
  | "connecting"
  | "reconnecting"
  | "connected"
  | "disconnected"
  | "error"
  | "exited";

export type ServerControl =
  | {
      type: "ready";
      pid: number;
      shell: string;
      home?: string;
      cols: number;
      rows: number;
      protocol?: number;
      sessionId?: string;
      sessionCapability?: string;
      outputSequence?: number;
      inputSequence?: number;
    }
  | { type: "exit"; exitCode: number; signal?: number }
  | { type: "working-directory"; cwd: string }
  | { type: "error"; code: string; message: string };

type ImageUploadControl =
  | { type: "image-upload-accepted"; requestId: string }
  | { type: "image-upload-ack"; requestId: string; bytes: number }
  | { type: "image-upload-complete"; requestId: string; path: string }
  | {
      type: "image-upload-error";
      requestId: string;
      code: string;
      message: string;
    };

type IncomingControl = ServerControl | ImageUploadControl;

export interface TerminalSocketCallbacks {
  onData: (data: Uint8Array) => void;
  onControl: (control: ServerControl) => void;
  onState: (state: ConnectionState, detail?: string) => void;
}

export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

type WebSocketLocation = Pick<Location, "protocol" | "host">;
type TokenLocation = Pick<Location, "hash" | "pathname" | "search">;
type TokenStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type TokenHistory = Pick<History, "state" | "replaceState">;

export const MAX_PENDING_INPUT_BYTES = 64 * 1024;
export const TERMINAL_TOKEN_STORAGE_KEY = "browser-tty.token";
export const TERMINAL_SESSION_STORAGE_KEY = "browser-tty.session";
export const TERMINAL_LAUNCH_STORAGE_KEY = "browser-tty.new-session-launch";
export const TERMINAL_REMOTE_LAUNCH_STORAGE_KEY = "browser-tty.remote-launch";
const MAX_TERMINAL_TOKEN_BYTES = 8 * 1024;
const MAX_WORKING_DIRECTORY_BYTES = 16 * 1024;
const MAX_CONTROL_TEXT_BYTES = 16 * 1024;
export const TERMINAL_HEARTBEAT_INTERVAL_MS = 15_000;
export const TERMINAL_HEARTBEAT_TIMEOUT_MS = 5_000;
const encoder = new TextEncoder();

export function terminalWebSocketUrl(
  location: WebSocketLocation,
  initialSize: TerminalSize,
  additionalQuery: Readonly<Record<string, string | undefined>> = {},
): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const query = new URLSearchParams({
    cols: String(initialSize.cols),
    rows: String(initialSize.rows),
  });
  for (const [key, value] of Object.entries(additionalQuery)) {
    if (value !== undefined && key !== "cols" && key !== "rows") {
      query.set(key, value);
    }
  }
  return `${protocol}//${location.host}/terminal?${query.toString()}`;
}

export function isValidTerminalToken(
  value: string | null | undefined,
): value is string {
  return (
    value !== null &&
    value !== undefined &&
    value.length > 0 &&
    encoder.encode(value).byteLength <= MAX_TERMINAL_TOKEN_BYTES
  );
}

/** Read the current capability without consuming or exposing the URL fragment. */
export function peekTerminalToken(
  location: Pick<TokenLocation, "hash">,
  storage: Pick<TokenStorage, "getItem">,
): string | undefined {
  const fragment = new URLSearchParams(
    location.hash.startsWith("#") ? location.hash.slice(1) : location.hash,
  );
  if (fragment.has("token")) {
    const candidates = fragment.getAll("token");
    const token = candidates.length === 1 ? candidates[0] : undefined;
    return isValidTerminalToken(token) ? token : undefined;
  }
  try {
    const stored = storage.getItem(TERMINAL_TOKEN_STORAGE_KEY);
    return isValidTerminalToken(stored) ? stored : undefined;
  } catch {
    return undefined;
  }
}

export function tokenWebSocketProtocol(token: string): string {
  const bytes = encoder.encode(token);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `browser-tty.auth.${btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

/**
 * Moves a fragment token into session-scoped storage before it can linger in
 * copied URLs or browser history. A fragment token always takes precedence;
 * storage is consulted only when the fragment has no token parameter.
 */
export function consumeTerminalToken(
  location: TokenLocation,
  storage: TokenStorage,
  history: TokenHistory,
): string | undefined {
  const fragment = new URLSearchParams(
    location.hash.startsWith("#") ? location.hash.slice(1) : location.hash,
  );

  if (fragment.has("token")) {
    try {
      history.replaceState(
        history.state,
        "",
        `${location.pathname}${location.search}`,
      );
    } catch {
      // Authentication can still proceed if a restrictive embed blocks the
      // History API; the token is never copied into an error message.
    }

    const candidates = fragment.getAll("token");
    const token = candidates.length === 1 ? candidates[0] : undefined;
    if (!isValidTerminalToken(token)) {
      try {
        storage.removeItem(TERMINAL_TOKEN_STORAGE_KEY);
      } catch {
        // Storage may be disabled by browser privacy settings.
      }
      return undefined;
    }

    try {
      storage.setItem(TERMINAL_TOKEN_STORAGE_KEY, token);
    } catch {
      // The in-memory value remains usable for this connection.
    }
    return token;
  }

  let stored: string | null = null;
  try {
    stored = storage.getItem(TERMINAL_TOKEN_STORAGE_KEY);
  } catch {
    return undefined;
  }
  if (isValidTerminalToken(stored)) return stored;

  if (stored !== null) {
    try {
      storage.removeItem(TERMINAL_TOKEN_STORAGE_KEY);
    } catch {
      // Ignore cleanup failures from restricted storage.
    }
  }
  return undefined;
}

function isIncomingControl(value: unknown): value is IncomingControl {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  if (type === "ready") {
    const ready = value as Record<string, unknown>;
    const sessionId = ready.sessionId;
    const sessionCapability = ready.sessionCapability;
    const sessionCredentialsValid =
      (sessionId === undefined && sessionCapability === undefined) ||
      (typeof sessionId === "string" &&
        SESSION_ID_PATTERN.test(sessionId) &&
        typeof sessionCapability === "string" &&
        SESSION_CAPABILITY_PATTERN.test(sessionCapability));
    return (
      Number.isSafeInteger(ready.pid) &&
      (ready.pid as number) > 0 &&
      isBoundedControlText(ready.shell, false) &&
      (ready.home === undefined || isBoundedControlText(ready.home, true)) &&
      Number.isSafeInteger(ready.cols) &&
      (ready.cols as number) >= 2 &&
      (ready.cols as number) <= 256 &&
      Number.isSafeInteger(ready.rows) &&
      (ready.rows as number) >= 2 &&
      (ready.rows as number) <= 200 &&
      (ready.protocol === undefined ||
        ready.protocol === SESSION_PROTOCOL_VERSION) &&
      sessionCredentialsValid &&
      isOptionalSequence(ready.outputSequence) &&
      isOptionalSequence(ready.inputSequence)
    );
  }
  if (type === "exit") {
    const exit = value as Record<string, unknown>;
    return (
      Number.isSafeInteger(exit.exitCode) &&
      (exit.exitCode as number) >= 0 &&
      (exit.signal === undefined ||
        (Number.isSafeInteger(exit.signal) && (exit.signal as number) >= 0))
    );
  }
  if (type === "error") {
    const error = value as Record<string, unknown>;
    return (
      (error.code === "invalid-control" ||
        error.code === "spawn-failed" ||
        error.code === "output-overflow" ||
        error.code === "session-unavailable") &&
      isBoundedControlText(error.message, false)
    );
  }
  if (type === "working-directory") {
    const cwd = (value as { cwd?: unknown }).cwd;
    return (
      typeof cwd === "string" &&
      cwd.startsWith("/") &&
      !cwd.includes("\0") &&
      encoder.encode(cwd).byteLength <= MAX_WORKING_DIRECTORY_BYTES
    );
  }
  if (
    type !== "image-upload-accepted" &&
    type !== "image-upload-ack" &&
    type !== "image-upload-complete" &&
    type !== "image-upload-error"
  ) {
    return false;
  }
  return (
    "requestId" in value &&
    typeof (value as { requestId?: unknown }).requestId === "string"
  );
}

function isBoundedControlText(value: unknown, allowEmpty: boolean): value is string {
  return (
    typeof value === "string" &&
    (allowEmpty || value.length > 0) &&
    !value.includes("\0") &&
    encoder.encode(value).byteLength <= MAX_CONTROL_TEXT_BYTES
  );
}

function isOptionalSequence(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0);
}

const uploadControlTimeoutMs = 15_000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function uploadFailure(
  control: Extract<ImageUploadControl, { type: "image-upload-error" }>,
): Error {
  const error = new Error(control.message);
  error.name = control.code;
  return error;
}

interface UploadWaiter {
  readonly requestId: string;
  readonly accept: (control: ImageUploadControl) => boolean;
  readonly resolve: (control: ImageUploadControl) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
}

export class TerminalSocket {
  private socket: WebSocket | undefined;
  private pendingResize: TerminalSize | undefined;
  private currentSize: TerminalSize | undefined;
  private readonly pendingInput: Array<{
    sequence: number;
    data: Uint8Array<ArrayBuffer>;
  }> = [];
  private pendingInputBytes = 0;
  private acceptsPendingInput = false;
  private receivedExitControl = false;
  private uploadQueue: Promise<unknown> = Promise.resolve();
  private uploadWaiter: UploadWaiter | undefined;
  private sessionId: string | undefined;
  private sessionCapability: string | undefined;
  private inputSequence = 0;
  private acknowledgedInputSequence = 0;
  private outputSequence = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private legacyResumeAttempt = false;
  private explicitlyClosed = false;
  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatDeadline: ReturnType<typeof setTimeout> | undefined;
  private heartbeatNonce = 0;

  public constructor(private readonly callbacks: TerminalSocketCallbacks) {}

  public sessionCredentials():
    | { readonly sessionId: string; readonly sessionCapability: string }
    | undefined {
    return this.sessionId === undefined || this.sessionCapability === undefined
      ? undefined
      : {
          sessionId: this.sessionId,
          sessionCapability: this.sessionCapability,
        };
  }

  public connect(): void {
    if (this.explicitlyClosed) return;
    if (
      this.socket !== undefined &&
      (this.socket.readyState === WebSocket.CONNECTING ||
        this.socket.readyState === WebSocket.OPEN)
    ) {
      return;
    }

    const initialSize = this.pendingResize ?? this.currentSize;
    if (initialSize === undefined) {
      this.callbacks.onState("error", "Terminal size is unavailable");
      return;
    }
    this.currentSize = initialSize;
    this.pendingResize = this.sessionId === undefined ? undefined : initialSize;
    this.callbacks.onState(
      this.reconnectAttempt === 0 ? "connecting" : "reconnecting",
    );

    let token: string | undefined;
    try {
      token = consumeTerminalToken(
        window.location,
        window.sessionStorage,
        window.history,
      );
    } catch {
      // Accessing sessionStorage itself can throw in restricted contexts.
      token = undefined;
    }
    let socket: WebSocket;
    let launchToken: string | undefined;
    let remoteLaunchToken: string | undefined;
    if (this.sessionId === undefined) {
      try {
        const remoteStored = window.sessionStorage.getItem(
          TERMINAL_REMOTE_LAUNCH_STORAGE_KEY,
        );
        if (
          remoteStored !== null &&
          REMOTE_LAUNCH_CAPABILITY_PATTERN.test(remoteStored)
        ) {
          remoteLaunchToken = remoteStored;
          token = undefined;
          window.sessionStorage.removeItem(TERMINAL_TOKEN_STORAGE_KEY);
          window.sessionStorage.removeItem(TERMINAL_LAUNCH_STORAGE_KEY);
        } else {
          if (remoteStored !== null) {
            window.sessionStorage.removeItem(TERMINAL_REMOTE_LAUNCH_STORAGE_KEY);
          }
          const stored = window.sessionStorage.getItem(TERMINAL_LAUNCH_STORAGE_KEY);
          if (stored !== null && NEW_SESSION_LAUNCH_PATTERN.test(stored)) {
            launchToken = stored;
          } else if (stored !== null) {
            window.sessionStorage.removeItem(TERMINAL_LAUNCH_STORAGE_KEY);
          }
        }
      } catch {}
    }
    const legacyResume =
      this.legacyResumeAttempt &&
      this.sessionId !== undefined &&
      this.sessionCapability !== undefined;
    this.legacyResumeAttempt = false;
    try {
      socket = new WebSocket(
        terminalWebSocketUrl(window.location, initialSize, {
          protocol: String(SESSION_PROTOCOL_VERSION),
          sessionId: this.sessionId,
          sessionCapability: legacyResume
            ? this.sessionCapability
            : undefined,
          outputSequence: String(this.outputSequence),
          inputSequence: String(this.acknowledgedInputSequence),
          [NEW_SESSION_LAUNCH_QUERY_KEY]: launchToken,
          [REMOTE_LAUNCH_QUERY_KEY]: remoteLaunchToken,
        }),
        [
          "browser-tty",
          ...(token === undefined ? [] : [tokenWebSocketProtocol(token)]),
          ...(this.sessionCapability === undefined || legacyResume ? [] : [
            SESSION_RESUME_PROTOCOL_PREFIX + this.sessionCapability,
          ]),
        ],
      );
    } catch {
      this.pendingResize = initialSize;
      this.callbacks.onState("error", "Unable to open terminal connection");
      return;
    }
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.acceptsPendingInput = true;
    this.receivedExitControl = false;

    let opened = false;
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      opened = true;
      this.acceptsPendingInput = false;
      this.reconnectAttempt = 0;
      this.callbacks.onState("connected");
      if (launchToken !== undefined) {
        try {
          window.sessionStorage.removeItem(TERMINAL_LAUNCH_STORAGE_KEY);
        } catch {}
      }
      if (remoteLaunchToken !== undefined) {
        try {
          window.sessionStorage.removeItem(TERMINAL_REMOTE_LAUNCH_STORAGE_KEY);
        } catch {}
      }
      this.flushResize();
      this.flushInput(socket);
      this.scheduleHeartbeat(socket);
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      if (event.data instanceof ArrayBuffer) {
        const decoded = decodeSequencedBytes(new Uint8Array(event.data));
        if (decoded === null || decoded.sequence > this.outputSequence) {
          socket.close(
            TERMINAL_PROTOCOL_ERROR_CLOSE_CODE,
            "invalid terminal output sequence",
          );
          return;
        }
        const duplicateBytes = this.outputSequence - decoded.sequence;
        const data = decoded.payload.subarray(Math.max(duplicateBytes, 0));
        if (data.byteLength > 0) {
          this.callbacks.onData(data);
          this.outputSequence += data.byteLength;
        }
        if (this.socket === socket && socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              type: "output-ack",
              bytes: Math.max(data.byteLength, 1),
              sequence: this.outputSequence,
            }),
          );
        }
        return;
      }
      if (typeof event.data === "string") this.handleTextMessage(event.data);
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) {
        this.rejectUpload(
          new Error("The terminal connection failed during image paste."),
        );
        this.callbacks.onState("reconnecting", "Gateway connection lost");
      }
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.clearHeartbeat();
      this.socket = undefined;
      this.rejectUpload(
        new Error("The terminal connection closed during image paste."),
      );
      if (!this.receivedExitControl) {
        const protocolError =
          event.code === 1008 ||
          event.code === TERMINAL_PROTOCOL_ERROR_CLOSE_CODE;
        if (!this.explicitlyClosed && !protocolError) {
          // A gateway from before the header-credential migration rejects the
          // secure resume handshake before opening. Retry once using the old
          // query form so declarative rollbacks do not destroy a live PTY.
          this.legacyResumeAttempt =
            !opened && !legacyResume && this.sessionCapability !== undefined;
          this.callbacks.onState(
            "reconnecting",
            event.reason || "Gateway unavailable",
          );
          this.scheduleReconnect();
        } else {
          if (protocolError) this.clearSession();
          this.callbacks.onState(
            "disconnected",
            event.reason || `Connection closed (${event.code})`,
          );
        }
      }
    });
  }

  public sendInput(data: string | Uint8Array): void {
    const socket = this.socket;
    if (data.length === 0 || this.explicitlyClosed) return;

    const encoded =
      typeof data === "string" ? encoder.encode(data) : Uint8Array.from(data);
    if (this.pendingInputBytes + encoded.byteLength > MAX_PENDING_INPUT_BYTES) {
      return;
    }
    const queued = { sequence: this.inputSequence, data: encoded };
    this.inputSequence += encoded.byteLength;
    this.pendingInput.push(queued);
    this.pendingInputBytes += encoded.byteLength;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(encodeSequencedBytes(queued.sequence, queued.data));
    }
  }

  public resize(cols: number, rows: number): void {
    this.pendingResize = { cols, rows };
    this.currentSize = this.pendingResize;
    this.flushResize();
  }

  public checkConnection(): void {
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) this.sendHeartbeat(socket);
  }

  public uploadImage(image: Blob): Promise<string> {
    const upload = this.uploadQueue.then(() => this.performImageUpload(image));
    this.uploadQueue = upload.catch(() => undefined);
    return upload;
  }

  public close(): void {
    this.explicitlyClosed = true;
    this.clearSession();
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.clearHeartbeat();
    const socket = this.socket;
    this.socket = undefined;
    this.rejectUpload(new Error("Image paste was cancelled."));
    this.acceptsPendingInput = false;
    this.clearPendingInput();
    if (
      socket !== undefined &&
      (socket.readyState === WebSocket.CONNECTING ||
        socket.readyState === WebSocket.OPEN)
    ) {
      socket.close(1000, "Page closed");
    }
  }

  private flushInput(socket: WebSocket): void {
    for (const pending of this.pendingInput) {
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN)
        return;
      const duplicate = this.acknowledgedInputSequence - pending.sequence;
      if (duplicate < pending.data.byteLength) {
        socket.send(
          encodeSequencedBytes(
            pending.sequence + Math.max(duplicate, 0),
            pending.data.subarray(Math.max(duplicate, 0)),
          ),
        );
      }
    }
  }

  private clearPendingInput(): void {
    this.pendingInput.length = 0;
    this.pendingInputBytes = 0;
  }

  private flushResize(): void {
    if (
      this.pendingResize === undefined ||
      this.socket?.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    this.socket.send(JSON.stringify({ type: "resize", ...this.pendingResize }));
    this.pendingResize = undefined;
  }

  private handleTextMessage(message: string): void {
    try {
      const control: unknown = JSON.parse(message);
      if (
        typeof control === "object" &&
        control !== null &&
        (control as { type?: unknown }).type === "heartbeat-ack" &&
        Number.isSafeInteger((control as { nonce?: unknown }).nonce)
      ) {
        this.acceptHeartbeat((control as { nonce: number }).nonce);
        return;
      }
      if (
        typeof control === "object" &&
        control !== null &&
        (control as { type?: unknown }).type === "input-ack" &&
        Number.isSafeInteger((control as { sequence?: unknown }).sequence)
      ) {
        this.acknowledgeInput((control as { sequence: number }).sequence);
        return;
      }
      if (isIncomingControl(control)) {
        if (
          control.type === "image-upload-accepted" ||
          control.type === "image-upload-ack" ||
          control.type === "image-upload-complete" ||
          control.type === "image-upload-error"
        ) {
          this.handleUploadControl(control);
          return;
        }
        if (control.type === "ready") this.acceptReady(control);
        if (
          control.type === "error" &&
          control.code === "session-unavailable"
        ) {
          this.receivedExitControl = true;
          this.clearSession();
        }
        if (control.type === "exit") {
          this.receivedExitControl = true;
          this.clearSession();
        }
        this.callbacks.onControl(control);
      }
    } catch {
      this.callbacks.onState("error", "Received an invalid server message");
    }
  }

  private scheduleHeartbeat(socket: WebSocket): void {
    if (this.heartbeatTimer !== undefined) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = undefined;
      this.sendHeartbeat(socket);
    }, TERMINAL_HEARTBEAT_INTERVAL_MS);
  }

  private sendHeartbeat(socket: WebSocket): void {
    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
    if (this.heartbeatDeadline !== undefined) return;
    const nonce = ++this.heartbeatNonce;
    socket.send(JSON.stringify({ type: "heartbeat", nonce }));
    this.heartbeatDeadline = setTimeout(() => {
      this.heartbeatDeadline = undefined;
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.clearHeartbeat();
      try {
        socket.close(
          TERMINAL_RECONNECT_CLOSE_CODE,
          "gateway heartbeat timed out",
        );
      } catch {
        // The stale socket is already detached, so reconnection must not depend
        // on a browser accepting the best-effort close frame.
      }
      this.callbacks.onState("reconnecting", "Gateway connection became stale");
      this.scheduleReconnect();
    }, TERMINAL_HEARTBEAT_TIMEOUT_MS);
  }

  private acceptHeartbeat(nonce: number): void {
    if (nonce !== this.heartbeatNonce || this.heartbeatDeadline === undefined)
      return;
    clearTimeout(this.heartbeatDeadline);
    this.heartbeatDeadline = undefined;
    const socket = this.socket;
    if (socket !== undefined) this.scheduleHeartbeat(socket);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearTimeout(this.heartbeatTimer);
    if (this.heartbeatDeadline !== undefined)
      clearTimeout(this.heartbeatDeadline);
    this.heartbeatTimer = undefined;
    this.heartbeatDeadline = undefined;
  }

  private acceptReady(
    control: Extract<ServerControl, { type: "ready" }>,
  ): void {
    if (
      control.protocol !== SESSION_PROTOCOL_VERSION ||
      typeof control.sessionId !== "string" ||
      !SESSION_ID_PATTERN.test(control.sessionId) ||
      typeof control.sessionCapability !== "string" ||
      !SESSION_CAPABILITY_PATTERN.test(control.sessionCapability)
    )
      return;
    this.sessionId = control.sessionId;
    this.sessionCapability = control.sessionCapability;
    try {
      window.sessionStorage.setItem(
        TERMINAL_SESSION_STORAGE_KEY,
        JSON.stringify({
          sessionId: this.sessionId,
          sessionCapability: this.sessionCapability,
        }),
      );
    } catch {}
  }

  private acknowledgeInput(sequence: number): void {
    if (
      sequence < this.acknowledgedInputSequence ||
      sequence > this.inputSequence
    )
      return;
    this.acknowledgedInputSequence = sequence;
    while (this.pendingInput[0]) {
      const first = this.pendingInput[0];
      const end = first.sequence + first.data.byteLength;
      if (end > sequence) break;
      this.pendingInput.shift();
      this.pendingInputBytes -= first.data.byteLength;
    }
  }

  private scheduleReconnect(): void {
    if (
      this.explicitlyClosed ||
      this.receivedExitControl ||
      this.reconnectTimer !== undefined
    )
      return;
    const delay = Math.min(100 * 2 ** this.reconnectAttempt, 2_000);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
  }

  private clearSession(): void {
    this.sessionId = undefined;
    this.sessionCapability = undefined;
    this.legacyResumeAttempt = false;
    try {
      window.sessionStorage.removeItem(TERMINAL_SESSION_STORAGE_KEY);
    } catch {}
  }

  private async performImageUpload(image: Blob): Promise<string> {
    if (!isSupportedImageMimeType(image.type)) {
      throw new Error("Clipboard image type is not supported.");
    }
    if (image.size <= 0 || image.size > MAX_IMAGE_UPLOAD_BYTES) {
      throw new Error(
        `Clipboard images must be at most ${MAX_IMAGE_UPLOAD_BYTES / (1024 * 1024)} MiB.`,
      );
    }

    const requestId = crypto.randomUUID();
    try {
      this.sendUploadControl({
        type: "image-upload-start",
        requestId,
        mimeType: image.type,
        bytes: image.size,
      });
      await this.waitForUploadControl(
        requestId,
        (control) => control.type === "image-upload-accepted",
      );

      let offset = 0;
      while (offset < image.size) {
        const bytes = new Uint8Array(
          await image
            .slice(offset, offset + IMAGE_UPLOAD_CHUNK_BYTES)
            .arrayBuffer(),
        );
        this.sendUploadControl({
          type: "image-upload-chunk",
          requestId,
          offset,
          data: bytesToBase64(bytes),
        });
        offset += bytes.byteLength;
        await this.waitForUploadControl(
          requestId,
          (control) =>
            control.type === "image-upload-ack" && control.bytes === offset,
        );
      }

      this.sendUploadControl({ type: "image-upload-finish", requestId });
      const complete = await this.waitForUploadControl(
        requestId,
        (control) => control.type === "image-upload-complete",
      );
      if (complete.type !== "image-upload-complete") {
        throw new Error("The image upload completed with an invalid response.");
      }
      return complete.path;
    } catch (error) {
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.socket.send(
          JSON.stringify({ type: "image-upload-cancel", requestId }),
        );
      }
      throw error;
    }
  }

  private sendUploadControl(control: object): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new Error("The terminal is not connected.");
    }
    this.socket.send(JSON.stringify(control));
  }

  private waitForUploadControl(
    requestId: string,
    accept: (control: ImageUploadControl) => boolean,
  ): Promise<ImageUploadControl> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.uploadWaiter?.requestId !== requestId) return;
        this.uploadWaiter = undefined;
        reject(new Error("Image paste timed out."));
      }, uploadControlTimeoutMs);
      this.uploadWaiter = { requestId, accept, resolve, reject, timeout };
    });
  }

  private handleUploadControl(control: ImageUploadControl): void {
    const waiter = this.uploadWaiter;
    if (waiter === undefined || waiter.requestId !== control.requestId) return;
    if (control.type === "image-upload-error") {
      clearTimeout(waiter.timeout);
      this.uploadWaiter = undefined;
      waiter.reject(uploadFailure(control));
      return;
    }
    if (!waiter.accept(control)) return;
    clearTimeout(waiter.timeout);
    this.uploadWaiter = undefined;
    waiter.resolve(control);
  }

  private rejectUpload(error: Error): void {
    const waiter = this.uploadWaiter;
    if (waiter === undefined) return;
    clearTimeout(waiter.timeout);
    this.uploadWaiter = undefined;
    waiter.reject(error);
  }
}
