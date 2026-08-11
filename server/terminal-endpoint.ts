import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import type { AccessConfig } from "./access-config.js";
import { parseInitialTerminalSize, type TerminalSize } from "./protocol.js";
import { readPtyLaunchConfig } from "./pty-config.js";
import { sendServerControl, TerminalSession } from "./terminal-session.js";
import {
  evaluateWebSocketAccess,
  isTerminalUpgradePath,
} from "./websocket-policy.js";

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

function initialSize(request: IncomingMessage): TerminalSize | null {
  const host = Array.isArray(request.headers.host)
    ? request.headers.host[0]
    : request.headers.host;
  if (!request.url || !host) {
    return null;
  }

  try {
    return parseInitialTerminalSize(
      new URL(request.url, `http://${host}`).searchParams,
    );
  } catch {
    return null;
  }
}

export function attachTerminalEndpoint(
  server: HttpServer,
  accessConfig: AccessConfig,
): TerminalEndpoint {
  const webSocketServer = new WebSocketServer({
    noServer: true,
    clientTracking: true,
    maxPayload: MAX_INCOMING_MESSAGE_BYTES,
    perMessageDeflate: false,
    handleProtocols: (protocols) =>
      protocols.has("browser-tty") ? "browser-tty" : false,
  });
  const sessions = new Set<TerminalSession>();
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let reservedSessions = 0;

  webSocketServer.on("connection", (socket: WebSocket, request) => {
    if (closing) {
      socket.close(1001, "server shutting down");
      return;
    }

    const requestedSize = initialSize(request);
    if (requestedSize === null) {
      socket.close(1008, "terminal size is invalid");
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
    session = new TerminalSession(socket, launchConfig, requestedSize, () => {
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

    const accessRequest = {
      headers: request.headers,
      ...(request.url === undefined ? {} : { url: request.url }),
    };
    if (!evaluateWebSocketAccess(accessRequest, accessConfig).allow) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    if (initialSize(request) === null) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    if (sessions.size + reservedSessions >= accessConfig.maxSessions) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    reservedSessions += 1;
    try {
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        reservedSessions -= 1;
        webSocketServer.emit("connection", webSocket, request);
      });
    } catch {
      reservedSessions -= 1;
      socket.destroy();
    }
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
