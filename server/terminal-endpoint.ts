import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import type { AccessConfig } from "./access-config.js";
import { appearanceCookieHeaders } from "./appearance/auth-cookie.js";
import { parseInitialTerminalSize, type TerminalSize } from "./protocol.js";
import { readPtyLaunchConfig } from "./pty-config.js";
import { TerminalProxy } from "./terminal-proxy.js";
import type { NewSessionTicketStore } from "./new-session-tickets.js";
import type { RemoteLaunchTicketStore } from "./remote-launch-tickets.js";
import { authorizeRemoteLaunchUpgrade } from "./remote-launch-endpoint.js";
import { NEW_SESSION_LAUNCH_QUERY_KEY } from "../shared/new-session-ticket.js";
import {
  evaluateWebSocketAccess,
  hasSameOrigin,
  isTerminalUpgradePath,
} from "./websocket-policy.js";
import {
  SESSION_CAPABILITY_PATTERN,
  SESSION_ID_PATTERN,
  SESSION_PROTOCOL_VERSION,
  sessionResumeCapability,
} from "../shared/session-protocol.js";

const MAX_INCOMING_MESSAGE_BYTES = 1024 * 1024;
const CLOSE_GRACE_PERIOD_MS = 500;

export interface TerminalEndpoint {
  readonly sessionCount: number;
  close(options?: { readonly terminateSessions?: boolean }): Promise<void>;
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

interface ResumeCredential {
  readonly capability: string;
  readonly legacyQuery: boolean;
}

function resumeCredential(
  request: IncomingMessage,
  parameters?: URLSearchParams,
): ResumeCredential | null {
  if (!hasSameOrigin(request.headers)) return null;
  const host = Array.isArray(request.headers.host)
    ? request.headers.host[0]
    : request.headers.host;
  try {
    const query = parameters ??
      new URL(request.url ?? "", `http://${host ?? "localhost"}`).searchParams;
    if (
      query.get("protocol") !== String(SESSION_PROTOCOL_VERSION) ||
      !SESSION_ID_PATTERN.test(query.get("sessionId") ?? "")
    ) return null;
    const headerCapability = sessionResumeCapability(
      request.headers["sec-websocket-protocol"],
    );
    const queryCapabilities = query.getAll("sessionCapability");
    if (headerCapability !== null) {
      return queryCapabilities.length === 0
        ? { capability: headerCapability, legacyQuery: false }
        : null;
    }
    return queryCapabilities.length === 1 &&
      SESSION_CAPABILITY_PATTERN.test(queryCapabilities[0]!)
      ? { capability: queryCapabilities[0]!, legacyQuery: true }
      : null;
  } catch {
    return null;
  }
}

export function attachTerminalEndpoint(
  server: HttpServer,
  accessConfig: AccessConfig,
  runtimeDirectory: string,
  newSessionTickets?: NewSessionTicketStore,
  remoteLaunchTickets?: RemoteLaunchTicketStore,
): TerminalEndpoint {
  const webSocketServer = new WebSocketServer({
    noServer: true,
    clientTracking: true,
    maxPayload: MAX_INCOMING_MESSAGE_BYTES,
    perMessageDeflate: false,
    handleProtocols: (protocols) =>
      protocols.has("browser-tty") ? "browser-tty" : false,
  });
  const sessions = new Set<TerminalProxy>();
  const appearanceCookieRequests = new WeakSet<IncomingMessage>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

  webSocketServer.on("headers", (headers, request) => {
    if (
      accessConfig.token === undefined ||
      !appearanceCookieRequests.delete(request)
    ) return;
    const origin = Array.isArray(request.headers.origin)
      ? undefined
      : request.headers.origin;
    let secure = false;
    try {
      secure = origin !== undefined && new URL(origin).protocol === "https:";
    } catch {}
    headers.push(
      ...appearanceCookieHeaders(accessConfig.token, secure).map(
        (cookie) => `Set-Cookie: ${cookie}`,
      ),
    );
  });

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
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({
        type: "error",
        code: "spawn-failed",
        message:
          error instanceof Error
            ? error.message
            : "Terminal configuration is invalid.",
      }));
      socket.close(1011, "terminal configuration is invalid");
      return;
    }

    const host = Array.isArray(request.headers.host)
      ? request.headers.host[0]
      : request.headers.host;
    let parameters: URLSearchParams;
    try {
      parameters = new URL(request.url ?? "", `http://${host ?? "localhost"}`).searchParams;
    } catch {
      socket.close(1008, "terminal request is invalid");
      return;
    }
    const launchTokens = parameters.getAll(NEW_SESSION_LAUNCH_QUERY_KEY);
    const resume = resumeCredential(request, parameters);
    if (parameters.has("sessionCapability") && !resume?.legacyQuery) {
      socket.close(1008, "resume credentials must use the protocol header");
      return;
    }
    if (launchTokens.length > 0) {
      if (
        launchTokens.length !== 1 ||
        parameters.has("sessionId") ||
        resume !== null
      ) {
        socket.close(1008, "new-session launch is invalid");
        return;
      }
      const cwd = newSessionTickets?.consumeLaunch(launchTokens[0]);
      if (cwd === undefined) {
        socket.close(1008, "new-session launch is invalid");
        return;
      }
      launchConfig = { ...launchConfig, cwd };
    }
    void TerminalProxy.create(
      socket,
      parameters,
      runtimeDirectory,
      launchConfig,
      requestedSize,
      () => {
        if (session !== undefined) sessions.delete(session);
      },
      resume?.capability ?? null,
      resume?.legacyQuery ?? false,
    ).then((created) => {
      session = created;
      sessions.add(created);
    }).catch((error: unknown) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: "error",
          code: parameters.has("sessionId") ? "session-unavailable" : "spawn-failed",
          message: error instanceof Error ? error.message : "Session worker failed to start.",
        }));
        socket.close(parameters.has("sessionId") ? 1008 : 1011, "session worker failed to start");
      }
    });
    let session: TerminalProxy | undefined;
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
    const accessDecision = evaluateWebSocketAccess(accessRequest, accessConfig);
    if (initialSize(request) === null) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const remoteLaunch =
      remoteLaunchTickets === undefined
        ? { kind: "absent" as const }
        : authorizeRemoteLaunchUpgrade(
            request,
            accessConfig,
            remoteLaunchTickets,
          );
    if (
      remoteLaunch.kind === "denied" ||
      (remoteLaunch.kind === "absent" &&
        !accessDecision.allow &&
        resumeCredential(request) === null)
    ) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    try {
      // Resume credentials are verified only after the 101 response by the
      // session worker. Mint the asset cookie only for requests that proved a
      // gateway-wide bearer or consumed a one-use remote launch capability.
      if (
        accessConfig.token !== undefined &&
        (accessDecision.allow || remoteLaunch.kind === "allowed")
      ) {
        appearanceCookieRequests.add(request);
      }
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketServer.emit("connection", webSocket, request);
      });
    } catch {
      socket.destroy();
    }
  };

  server.on("upgrade", handleUpgrade);

  return {
    get sessionCount() {
      return sessions.size;
    },
    close(options = {}) {
      if (closePromise) {
        return closePromise;
      }
      closing = true;
      server.off("upgrade", handleUpgrade);

      for (const session of sessions) {
        session.closeForGatewayReplacement(options.terminateSessions === true);
      }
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
      closePromise = webSocketClosure;
      return closePromise;
    },
  };
}
