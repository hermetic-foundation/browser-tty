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

function terminalWebSocketUrl(location: Location = window.location): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}/terminal`;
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
  private pendingResize: { cols: number; rows: number } | undefined;

  public constructor(private readonly callbacks: TerminalSocketCallbacks) {}

  public connect(): void {
    if (
      this.socket !== undefined &&
      (this.socket.readyState === WebSocket.CONNECTING ||
        this.socket.readyState === WebSocket.OPEN)
    ) {
      return;
    }

    this.callbacks.onState("connecting");
    const socket = new WebSocket(terminalWebSocketUrl());
    socket.binaryType = "arraybuffer";
    this.socket = socket;

    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.callbacks.onState("connected");
      this.flushResize();
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      if (event.data instanceof ArrayBuffer) {
        this.callbacks.onData(new Uint8Array(event.data));
        return;
      }
      if (typeof event.data === "string") this.handleTextMessage(event.data);
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) {
        this.callbacks.onState("error", "WebSocket connection failed");
      }
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      if (event.code !== 1000) {
        this.callbacks.onState(
          "disconnected",
          event.reason || `Connection closed (${event.code})`,
        );
      }
    });
  }

  public sendInput(data: string): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(new TextEncoder().encode(data));
  }

  public resize(cols: number, rows: number): void {
    this.pendingResize = { cols, rows };
    this.flushResize();
  }

  public close(): void {
    const socket = this.socket;
    this.socket = undefined;
    if (
      socket !== undefined &&
      (socket.readyState === WebSocket.CONNECTING ||
        socket.readyState === WebSocket.OPEN)
    ) {
      socket.close(1000, "Page closed");
    }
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
      if (isServerControl(control)) this.callbacks.onControl(control);
    } catch {
      this.callbacks.onState("error", "Received an invalid server message");
    }
  }
}
