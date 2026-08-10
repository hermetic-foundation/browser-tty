import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { readPtyLaunchConfig } from "./pty-config.js";
import { sendServerControl, TerminalSession } from "./terminal-session.js";
import { hasSameOrigin, isTerminalUpgradePath } from "./websocket-policy.js";

const MAX_INCOMING_MESSAGE_BYTES = 1024 * 1024;
const CLOSE_GRACE_PERIOD_MS = 500;

export interface TerminalEndpoint {
  readonly sessionCount: number;
  close(): Promise<void>;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }

  const body = `${reason}\n`;
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      "Connection: close\r\n" +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "\r\n" +
      body,
  );
}

export function attachTerminalEndpoint(server: HttpServer): TerminalEndpoint {
  const webSocketServer = new WebSocketServer({
    noServer: true,
    clientTracking: true,
    maxPayload: MAX_INCOMING_MESSAGE_BYTES,
    perMessageDeflate: false,
  });
  const sessions = new Set<TerminalSession>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

  webSocketServer.on("connection", (socket: WebSocket) => {
    if (closing) {
      socket.close(1001, "server shutting down");
      return;
    }

    let launchConfig;
    try {
      launchConfig = readPtyLaunchConfig();
    } catch (error) {
      sendServerControl(socket, {
        type: "error",
        code: "spawn-failed",
        message:
          error instanceof Error
            ? error.message
            : "Terminal configuration is invalid.",
      });
      socket.close(1011, "terminal configuration is invalid");
      return;
    }

    let session: TerminalSession;
    session = new TerminalSession(socket, launchConfig, () => {
      sessions.delete(session);
    });
    sessions.add(session);
    session.start();
  });

  const handleUpgrade = (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void => {
    if (
      !isTerminalUpgradePath(request.url, request.headers.host) ||
      closing
    ) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    if (!hasSameOrigin(request.headers)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      webSocketServer.emit("connection", webSocket, request);
    });
  };

  server.on("upgrade", handleUpgrade);

  return {
    get sessionCount() {
      return sessions.size;
    },
    close() {
      if (closePromise) {
        return closePromise;
      }
      closing = true;
      server.off("upgrade", handleUpgrade);

      const sessionClosures = [...sessions].map((session) => session.close());
      for (const socket of webSocketServer.clients) {
        if (socket.readyState === WebSocket.OPEN) {
          socket.close(1001, "server shutting down");
        }
      }

      const webSocketClosure = new Promise<void>((resolve) => {
        const forceCloseTimer = setTimeout(() => {
          for (const socket of webSocketServer.clients) {
            socket.terminate();
          }
        }, CLOSE_GRACE_PERIOD_MS);
        forceCloseTimer.unref();

        webSocketServer.close(() => {
          clearTimeout(forceCloseTimer);
          resolve();
        });
      });
      closePromise = Promise.all([...sessionClosures, webSocketClosure]).then(
        () => undefined,
      );
      return closePromise;
    },
  };
}
