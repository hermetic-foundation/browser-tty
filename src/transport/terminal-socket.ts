export type ConnectionState =
  | "connecting"
  | "connected"
  | "disconnected"
  | "error"
  | "exited";

export type ServerControl =
  | {
      type: "ready";
      pid: number;
      shell: string;
      cols: number;
      rows: number;
    }
  | { type: "exit"; exitCode: number; signal?: number }
  | { type: "error"; code: string; message: string };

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
const MAX_TERMINAL_TOKEN_BYTES = 8 * 1024;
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

function isServerControl(value: unknown): value is ServerControl {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return type === "ready" || type === "exit" || type === "error";
}

export class TerminalSocket {
  private socket: WebSocket | undefined;
  private pendingResize: TerminalSize | undefined;
  private readonly pendingInput: Uint8Array<ArrayBuffer>[] = [];
  private pendingInputBytes = 0;
  private acceptsPendingInput = false;
  private receivedExitControl = false;

  public constructor(private readonly callbacks: TerminalSocketCallbacks) {}

  public connect(): void {
    if (
      this.socket !== undefined &&
      (this.socket.readyState === WebSocket.CONNECTING ||
        this.socket.readyState === WebSocket.OPEN)
    ) {
      return;
    }

    const initialSize = this.pendingResize;
    if (initialSize === undefined) {
      this.callbacks.onState("error", "Terminal size is unavailable");
      return;
    }
    this.pendingResize = undefined;
    this.clearPendingInput();
    this.callbacks.onState("connecting");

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
    try {
      socket = new WebSocket(
        terminalWebSocketUrl(window.location, initialSize),
        token === undefined
          ? ["browser-tty"]
          : ["browser-tty", tokenWebSocketProtocol(token)],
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

    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.acceptsPendingInput = false;
      this.callbacks.onState("connected");
      this.flushResize();
      this.flushInput(socket);
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      if (event.data instanceof ArrayBuffer) {
        const data = new Uint8Array(event.data);
        this.callbacks.onData(data);
        if (
          data.byteLength > 0 &&
          this.socket === socket &&
          socket.readyState === WebSocket.OPEN
        ) {
          socket.send(
            JSON.stringify({ type: "output-ack", bytes: data.byteLength }),
          );
        }
        return;
      }
      if (typeof event.data === "string") this.handleTextMessage(event.data);
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) {
        this.acceptsPendingInput = false;
        this.clearPendingInput();
        this.callbacks.onState("error", "WebSocket connection failed");
      }
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.acceptsPendingInput = false;
      this.clearPendingInput();
      if (!this.receivedExitControl) {
        this.callbacks.onState(
          "disconnected",
          event.reason || `Connection closed (${event.code})`,
        );
      }
    });
  }

  public sendInput(data: string | Uint8Array): void {
    const socket = this.socket;
    if (socket === undefined || data.length === 0) return;

    const encoded =
      typeof data === "string" ? encoder.encode(data) : Uint8Array.from(data);
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(encoded);
      return;
    }
    if (
      socket.readyState !== WebSocket.CONNECTING ||
      !this.acceptsPendingInput ||
      this.pendingInputBytes + encoded.byteLength > MAX_PENDING_INPUT_BYTES
    ) {
      return;
    }

    this.pendingInput.push(encoded);
    this.pendingInputBytes += encoded.byteLength;
  }

  public resize(cols: number, rows: number): void {
    this.pendingResize = { cols, rows };
    this.flushResize();
  }

  public close(): void {
    const socket = this.socket;
    this.socket = undefined;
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
    const pending = this.pendingInput.splice(0);
    this.pendingInputBytes = 0;
    for (const data of pending) {
      if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(data);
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
      if (isServerControl(control)) {
        if (control.type === "exit") this.receivedExitControl = true;
        this.callbacks.onControl(control);
      }
    } catch {
      this.callbacks.onState("error", "Received an invalid server message");
    }
  }
}
