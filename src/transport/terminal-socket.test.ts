import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PENDING_INPUT_BYTES,
  TERMINAL_HEARTBEAT_INTERVAL_MS,
  TERMINAL_HEARTBEAT_TIMEOUT_MS,
  TERMINAL_LAUNCH_STORAGE_KEY,
  TERMINAL_REMOTE_LAUNCH_STORAGE_KEY,
  TERMINAL_TOKEN_STORAGE_KEY,
  TerminalSocket,
  consumeTerminalToken,
  peekTerminalToken,
  terminalWebSocketUrl,
  tokenWebSocketProtocol,
  type TerminalSocketCallbacks,
} from "./terminal-socket.js";
import {
  decodeSequencedBytes,
  encodeSequencedBytes,
  TERMINAL_PROTOCOL_ERROR_CLOSE_CODE,
  TERMINAL_RECONNECT_CLOSE_CODE,
} from "../../shared/session-protocol.js";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    values,
  };
}

describe("terminal WebSocket URL", () => {
  it("includes the initial geometry and safely encoded additions", () => {
    expect(
      terminalWebSocketUrl(
        { protocol: "https:", host: "tty.example" },
        { cols: 120, rows: 36 },
        { token: "one & two", cols: "999" },
      ),
    ).toBe("wss://tty.example/terminal?cols=120&rows=36&token=one+%26+two");
  });

  it("encodes credentials as a URL-safe WebSocket subprotocol", () => {
    expect(tokenWebSocketProtocol("a secret+value")).toBe(
      "browser-tty.auth.YSBzZWNyZXQrdmFsdWU",
    );
  });
});

describe("terminal connection token", () => {
  it("peeks at fragment or stored credentials without consuming either", () => {
    const storage = memoryStorage({ [TERMINAL_TOKEN_STORAGE_KEY]: "saved" });
    expect(peekTerminalToken({ hash: "#token=fragment" }, storage)).toBe(
      "fragment",
    );
    expect(peekTerminalToken({ hash: "" }, storage)).toBe("saved");
    expect(
      peekTerminalToken({ hash: "#token=first&token=second" }, storage),
    ).toBeUndefined();
    expect(storage.values.get(TERMINAL_TOKEN_STORAGE_KEY)).toBe("saved");
  });

  it("moves one fragment token to session storage and removes the fragment", () => {
    const storage = memoryStorage();
    const replacements: (string | URL | null | undefined)[] = [];
    const token = consumeTerminalToken(
      {
        hash: "#token=s3cr%26t",
        pathname: "/terminal.html",
        search: "?theme=dark",
      },
      storage,
      {
        state: { retained: true },
        replaceState: (_data, _unused, url) => replacements.push(url),
      },
    );

    expect(token).toBe("s3cr&t");
    expect(storage.values.get(TERMINAL_TOKEN_STORAGE_KEY)).toBe("s3cr&t");
    expect(replacements).toEqual(["/terminal.html?theme=dark"]);
  });

  it("falls back to storage and rejects ambiguous fragment tokens", () => {
    const storage = memoryStorage({ [TERMINAL_TOKEN_STORAGE_KEY]: "saved" });
    const history = { state: null, replaceState: vi.fn() };

    expect(
      consumeTerminalToken(
        { hash: "", pathname: "/", search: "" },
        storage,
        history,
      ),
    ).toBe("saved");
    expect(
      consumeTerminalToken(
        { hash: "#token=first&token=second", pathname: "/", search: "" },
        storage,
        history,
      ),
    ).toBeUndefined();
    expect(storage.values.has(TERMINAL_TOKEN_STORAGE_KEY)).toBe(false);
  });
});

const sockets: FakeWebSocket[] = [];

class FakeWebSocket extends EventTarget {
  public static readonly CONNECTING = 0;
  public static readonly OPEN = 1;
  public static readonly CLOSING = 2;
  public static readonly CLOSED = 3;

  public readonly sent: (string | Uint8Array<ArrayBuffer>)[] = [];
  public readonly closeRequests: Array<{ code: number; reason: string }> = [];
  public readyState = FakeWebSocket.CONNECTING;
  public binaryType: BinaryType = "blob";

  public constructor(
    public readonly url: string,
    public readonly protocols?: string | string[],
  ) {
    super();
    sockets.push(this);
  }

  public send(data: string | Uint8Array<ArrayBuffer>): void {
    this.sent.push(data);
  }

  public open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  public fail(): void {
    this.dispatchEvent(new Event("error"));
  }

  public receive(data: ArrayBuffer | string): void {
    const event = new Event("message");
    Object.defineProperty(event, "data", { value: data });
    this.dispatchEvent(event);
  }

  public close(code = 1000, reason = ""): void {
    if (code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException(
        "The close code must be 1000 or in the range from 3000 to 4999.",
        "InvalidAccessError",
      );
    }
    this.closeRequests.push({ code, reason });
    this.remoteClose(code, reason);
  }

  public remoteClose(code = 1000, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    const event = new Event("close");
    Object.defineProperties(event, {
      code: { value: code },
      reason: { value: reason },
    });
    this.dispatchEvent(event);
  }
}

function socketFixture() {
  sockets.length = 0;
  const storage = memoryStorage();
  const replaceState = vi.fn();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("window", {
    location: {
      protocol: "http:",
      host: "127.0.0.1:3000",
      hash: "",
      pathname: "/",
      search: "",
    },
    sessionStorage: storage,
    history: { state: null, replaceState },
  });
  const callbacks: TerminalSocketCallbacks = {
    onData: vi.fn(),
    onControl: vi.fn(),
    onState: vi.fn(),
  };
  return { client: new TerminalSocket(callbacks), callbacks, storage };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function decodedPayload(data: string | Uint8Array<ArrayBuffer>): string {
  if (typeof data === "string") return data;
  const decoded = decodeSequencedBytes(data);
  if (decoded === null) throw new Error("Expected sequenced binary data");
  return new TextDecoder().decode(decoded.payload);
}

describe("terminal input queue", () => {
  it("forwards only bounded absolute working-directory reports", () => {
    const { client, callbacks } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0]!;
    socket.open();

    socket.receive(
      JSON.stringify({ type: "working-directory", cwd: "/home/user/project" }),
    );
    expect(callbacks.onControl).toHaveBeenCalledWith({
      type: "working-directory",
      cwd: "/home/user/project",
    });
    vi.mocked(callbacks.onControl).mockClear();

    socket.receive(
      JSON.stringify({ type: "working-directory", cwd: "relative/project" }),
    );
    socket.receive(
      JSON.stringify({
        type: "working-directory",
        cwd: `/tmp/${"x".repeat(17 * 1024)}`,
      }),
    );
    expect(callbacks.onControl).not.toHaveBeenCalled();
  });

  it("rejects malformed ready, exit, and error controls before UI delivery", () => {
    const { client, callbacks } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0]!;
    socket.open();

    const ready = {
      type: "ready",
      pid: 42,
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
      protocol: 2,
      sessionId: "a".repeat(32),
      sessionCapability: "A".repeat(43),
    };
    socket.receive(JSON.stringify(ready));
    expect(callbacks.onControl).toHaveBeenCalledWith(ready);
    vi.mocked(callbacks.onControl).mockClear();

    for (const control of [
      { ...ready, pid: 0 },
      { ...ready, shell: "" },
      { ...ready, shell: `/${"x".repeat(17 * 1024)}` },
      { ...ready, cols: 257 },
      { ...ready, sessionCapability: "not-a-capability" },
      { type: "exit", exitCode: "0" },
      { type: "error", code: "unknown", message: "bad" },
      {
        type: "error",
        code: "spawn-failed",
        message: "x".repeat(17 * 1024),
      },
    ]) {
      socket.receive(JSON.stringify(control));
    }

    expect(callbacks.onControl).not.toHaveBeenCalled();
  });

  it("uses a redeemed launch token once for the initial session", () => {
    const { client } = socketFixture();
    const launchToken = "L".repeat(43);
    window.sessionStorage.setItem(TERMINAL_LAUNCH_STORAGE_KEY, launchToken);
    client.resize(80, 24);
    client.connect();

    const socket = sockets[0]!;
    expect(new URL(socket.url).searchParams.get("newSessionLaunch")).toBe(
      launchToken,
    );
    expect(window.sessionStorage.getItem(TERMINAL_LAUNCH_STORAGE_KEY)).toBe(
      launchToken,
    );
    socket.open();
    expect(
      window.sessionStorage.getItem(TERMINAL_LAUNCH_STORAGE_KEY),
    ).toBeNull();
  });

  it("uses only a redeemed remote capability and removes it after opening", () => {
    const { client, storage } = socketFixture();
    const remoteLaunchToken = "R".repeat(43);
    storage.setItem(TERMINAL_REMOTE_LAUNCH_STORAGE_KEY, remoteLaunchToken);
    storage.setItem(TERMINAL_TOKEN_STORAGE_KEY, "gateway-token-must-not-leave");
    storage.setItem(TERMINAL_LAUNCH_STORAGE_KEY, "L".repeat(43));
    client.resize(80, 24);
    client.connect();

    const socket = sockets[0]!;
    expect(new URL(socket.url).searchParams.get("remoteLaunch")).toBe(
      remoteLaunchToken,
    );
    expect(new URL(socket.url).searchParams.has("newSessionLaunch")).toBe(false);
    expect(socket.protocols).toEqual(["browser-tty"]);
    expect(storage.getItem(TERMINAL_TOKEN_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(TERMINAL_REMOTE_LAUNCH_STORAGE_KEY)).toBe(
      remoteLaunchToken,
    );
    socket.open();
    expect(storage.getItem(TERMINAL_REMOTE_LAUNCH_STORAGE_KEY)).toBeNull();
  });

  it("keeps an active connection alive with acknowledged heartbeats", () => {
    vi.useFakeTimers();
    const { client, callbacks } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0]!;
    socket.open();
    socket.sent.length = 0;

    vi.advanceTimersByTime(TERMINAL_HEARTBEAT_INTERVAL_MS);
    expect(socket.sent).toEqual([
      JSON.stringify({ type: "heartbeat", nonce: 1 }),
    ]);
    socket.receive(JSON.stringify({ type: "heartbeat-ack", nonce: 1 }));
    vi.advanceTimersByTime(TERMINAL_HEARTBEAT_TIMEOUT_MS);

    expect(sockets).toHaveLength(1);
    expect(callbacks.onState).toHaveBeenLastCalledWith("connected");
  });

  it("abandons a stale post-suspend socket and resumes the session", () => {
    vi.useFakeTimers();
    const { client, callbacks } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const stale = sockets[0]!;
    stale.open();
    stale.receive(
      JSON.stringify({
        type: "ready",
        pid: 42,
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
        protocol: 2,
        sessionId: "a".repeat(32),
        sessionCapability: "A".repeat(43),
      }),
    );

    client.checkConnection();
    expect(stale.sent).toContain(
      JSON.stringify({ type: "heartbeat", nonce: 1 }),
    );
    vi.advanceTimersByTime(TERMINAL_HEARTBEAT_TIMEOUT_MS);

    expect(stale.readyState).toBe(FakeWebSocket.CLOSED);
    expect(stale.closeRequests).toEqual([
      {
        code: TERMINAL_RECONNECT_CLOSE_CODE,
        reason: "gateway heartbeat timed out",
      },
    ]);
    expect(callbacks.onState).toHaveBeenLastCalledWith(
      "reconnecting",
      "Gateway connection became stale",
    );
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
    expect(new URL(sockets[1]!.url).searchParams.get("sessionId")).toBe(
      "a".repeat(32),
    );
  });

  it("resumes with absolute offsets and retransmits only unacknowledged input", () => {
    vi.useFakeTimers();
    const { client } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const original = sockets[0]!;
    original.open();
    original.receive(
      JSON.stringify({
        type: "ready",
        pid: 42,
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
        protocol: 2,
        sessionId: "a".repeat(32),
        sessionCapability: "A".repeat(43),
        outputSequence: 0,
        inputSequence: 0,
      }),
    );
    client.sendInput("abc");
    original.receive(JSON.stringify({ type: "input-ack", sequence: 2 }));
    original.receive(
      encodeSequencedBytes(0, new TextEncoder().encode("out")).buffer,
    );
    original.remoteClose(1012, "gateway restarting");
    vi.advanceTimersByTime(100);

    const replacement = sockets[1]!;
    const url = new URL(replacement.url);
    expect(url.searchParams.get("sessionId")).toBe("a".repeat(32));
    expect(url.searchParams.has("sessionCapability")).toBe(false);
    expect(replacement.protocols).toContain("browser-tty.resume." + "A".repeat(43));
    expect(url.searchParams.get("outputSequence")).toBe("3");
    expect(url.searchParams.get("inputSequence")).toBe("2");
    replacement.open();
    expect(replacement.sent[0]).toBe(
      JSON.stringify({ type: "resize", cols: 80, rows: 24 }),
    );
    const retransmit = decodeSequencedBytes(
      replacement.sent[1] as Uint8Array<ArrayBuffer>,
    );
    expect(retransmit?.sequence).toBe(2);
    expect(new TextDecoder().decode(retransmit?.payload)).toBe("c");
  });

  it("falls back once to legacy query auth when a resume handshake cannot open", () => {
    vi.useFakeTimers();
    const { client } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const original = sockets[0]!;
    original.open();
    original.receive(JSON.stringify({
      type: "ready", pid: 42, shell: "/bin/sh", cols: 80, rows: 24,
      protocol: 2, sessionId: "a".repeat(32),
      sessionCapability: "A".repeat(43), outputSequence: 0, inputSequence: 0,
    }));
    original.remoteClose(1012, "gateway restarting");
    vi.advanceTimersByTime(100);

    const headerAttempt = sockets[1]!;
    expect(new URL(headerAttempt.url).searchParams.has("sessionCapability")).toBe(false);
    expect(headerAttempt.protocols).toContain("browser-tty.resume." + "A".repeat(43));
    headerAttempt.remoteClose(1006, "");
    vi.advanceTimersByTime(200);

    const legacyAttempt = sockets[2]!;
    expect(new URL(legacyAttempt.url).searchParams.get("sessionCapability"))
      .toBe("A".repeat(43));
    expect(legacyAttempt.protocols).not.toContain("browser-tty.resume." + "A".repeat(43));
  });

  it("acknowledges binary output only after delivering it", () => {
    const { client, callbacks } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];
    socket?.open();
    const output = encodeSequencedBytes(0, Uint8Array.of(1, 2, 3, 4)).buffer;
    const acknowledgement = JSON.stringify({
      type: "output-ack",
      bytes: 4,
      sequence: 4,
    });
    let acknowledgedDuringDelivery = true;
    vi.mocked(callbacks.onData).mockImplementation(() => {
      acknowledgedDuringDelivery =
        socket?.sent.includes(acknowledgement) ?? false;
    });

    socket?.receive(output);

    expect(callbacks.onData).toHaveBeenCalledWith(Uint8Array.of(1, 2, 3, 4));
    expect(acknowledgedDuringDelivery).toBe(false);
    expect(socket?.sent).toContain(acknowledgement);
  });

  it("ends a session after an invalid terminal output sequence", () => {
    vi.useFakeTimers();
    const { client, callbacks } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0]!;
    socket.open();

    socket.receive(encodeSequencedBytes(1, Uint8Array.of(1)).buffer);

    expect(socket.closeRequests).toEqual([
      {
        code: TERMINAL_PROTOCOL_ERROR_CLOSE_CODE,
        reason: "invalid terminal output sequence",
      },
    ]);
    expect(callbacks.onState).toHaveBeenLastCalledWith(
      "disconnected",
      "invalid terminal output sequence",
    );
    vi.runAllTimers();
    expect(sockets).toHaveLength(1);
  });

  it("does not acknowledge output after delivery closes the socket", () => {
    const { client, callbacks } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];
    socket?.open();
    vi.mocked(callbacks.onData).mockImplementation(() => client.close());

    socket?.receive(encodeSequencedBytes(0, Uint8Array.of(1, 2, 3, 4)).buffer);

    expect(socket?.sent).not.toContain(
      JSON.stringify({ type: "output-ack", bytes: 4, sequence: 4 }),
    );
  });

  it("reconnects after a remote gateway close", () => {
    vi.useFakeTimers();
    const { client, callbacks } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];
    socket?.open();

    socket?.remoteClose(1000, "Backend complete");

    expect(callbacks.onState).toHaveBeenLastCalledWith(
      "reconnecting",
      "Backend complete",
    );
    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);
  });

  it("suppresses the close event caused by explicit client teardown", () => {
    const { client, callbacks } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];
    socket?.open();
    vi.mocked(callbacks.onState).mockClear();

    client.close();

    expect(callbacks.onState).not.toHaveBeenCalled();
  });

  it("opens with measured geometry and flushes connecting data in order", () => {
    const { client } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];
    expect(socket?.url).toContain("/terminal?cols=80&rows=24");

    client.sendInput("first");
    client.sendInput("second");
    client.resize(100, 30);
    socket?.open();

    expect(socket?.sent[0]).toBe(
      JSON.stringify({ type: "resize", cols: 100, rows: 30 }),
    );
    expect(socket?.sent.slice(1).map(decodedPayload)).toEqual([
      "first",
      "second",
    ]);
  });

  it("preserves queued raw input bytes without UTF-8 transcoding", () => {
    const { client } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];

    client.sendInput(Uint8Array.of(0x1b, 0x5b, 0x4d, 0x20, 0x80, 0xff));
    socket?.open();

    const decoded = decodeSequencedBytes(
      socket?.sent[0] as Uint8Array<ArrayBuffer>,
    );
    expect(decoded?.sequence).toBe(0);
    expect(decoded?.payload).toEqual(
      Uint8Array.of(0x1b, 0x5b, 0x4d, 0x20, 0x80, 0xff),
    );
  });

  it("bounds connecting input at 64 KiB", () => {
    const { client } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];

    client.sendInput("x".repeat(MAX_PENDING_INPUT_BYTES));
    client.sendInput("overflow");
    socket?.open();

    expect(socket?.sent).toHaveLength(1);
    expect(socket?.sent[0]).toBeInstanceOf(Uint8Array);
    expect((socket?.sent[0] as Uint8Array).byteLength).toBe(
      8 + MAX_PENDING_INPUT_BYTES,
    );
  });

  it("retains connecting input across a gateway error", () => {
    const { client } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];

    client.sendInput("queued");
    socket?.fail();
    client.sendInput("after-error");
    socket?.open();

    expect(socket?.sent.map(decodedPayload)).toEqual(["queued", "after-error"]);
  });

  it("does not buffer while disconnected or across explicit close", () => {
    const { client } = socketFixture();
    client.sendInput("before-connect");
    client.resize(80, 24);
    client.connect();
    client.sendInput("queued");
    client.close();

    client.resize(90, 30);
    client.connect();
    expect(sockets).toHaveLength(1);
  });
});

describe("clipboard image transport", () => {
  it("uploads bounded chunks one acknowledgement at a time", async () => {
    const { client } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];
    socket?.open();
    const bytes = new Uint8Array(48 * 1024 + 3).fill(0x5a);
    const result = client.uploadImage(new Blob([bytes], { type: "image/png" }));

    await vi.waitFor(() => expect(socket?.sent).toHaveLength(1));
    const start = JSON.parse(String(socket?.sent[0])) as { requestId: string };
    socket?.receive(
      JSON.stringify({
        type: "image-upload-accepted",
        requestId: start.requestId,
      }),
    );

    await vi.waitFor(() => expect(socket?.sent).toHaveLength(2));
    const first = JSON.parse(String(socket?.sent[1])) as {
      data: string;
      offset: number;
    };
    expect(first.offset).toBe(0);
    expect(Buffer.from(first.data, "base64")).toEqual(
      Buffer.from(bytes.slice(0, 48 * 1024)),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(socket?.sent).toHaveLength(2);
    socket?.receive(
      JSON.stringify({
        type: "image-upload-ack",
        requestId: start.requestId,
        bytes: 48 * 1024,
      }),
    );

    await vi.waitFor(() => expect(socket?.sent).toHaveLength(3));
    const second = JSON.parse(String(socket?.sent[2])) as {
      data: string;
      offset: number;
    };
    expect(second.offset).toBe(48 * 1024);
    expect(Buffer.from(second.data, "base64")).toEqual(
      Buffer.from(bytes.slice(48 * 1024)),
    );
    socket?.receive(
      JSON.stringify({
        type: "image-upload-ack",
        requestId: start.requestId,
        bytes: bytes.byteLength,
      }),
    );

    await vi.waitFor(() => expect(socket?.sent).toHaveLength(4));
    socket?.receive(
      JSON.stringify({
        type: "image-upload-complete",
        requestId: start.requestId,
        path: "/run/user/1000/browser-tty/images/session/clipboard.png",
      }),
    );
    await expect(result).resolves.toBe(
      "/run/user/1000/browser-tty/images/session/clipboard.png",
    );
  });

  it("rejects unsupported and oversized clipboard images before transport", async () => {
    const { client } = socketFixture();
    client.resize(80, 24);
    client.connect();
    const socket = sockets[0];
    socket?.open();

    await expect(
      client.uploadImage(new Blob(["<svg/>"], { type: "image/svg+xml" })),
    ).rejects.toThrow("not supported");
    await expect(
      client.uploadImage(
        new Blob([new Uint8Array(8 * 1024 * 1024 + 1)], { type: "image/png" }),
      ),
    ).rejects.toThrow("at most 8 MiB");
    expect(socket?.sent).toEqual([]);
  });
});
