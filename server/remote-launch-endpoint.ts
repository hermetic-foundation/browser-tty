import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Express, Request } from "express";
import express from "express";
import {
  REMOTE_LAUNCH_QUERY_KEY,
  REMOTE_LAUNCH_TICKET_MINT_PATH,
  REMOTE_LAUNCH_TICKET_REDEEM_PATH,
} from "../shared/remote-access.js";
import { NEW_SESSION_LAUNCH_QUERY_KEY } from "../shared/new-session-ticket.js";
import { appearanceCookieHeaders } from "./appearance/auth-cookie.js";
import { isAllowedOrigin, isLoopbackHost, type AccessConfig } from "./access-config.js";
import { RemoteLaunchTicketStore } from "./remote-launch-tickets.js";
import { hasSameOrigin } from "./websocket-policy.js";

function secretsMatch(candidate: string | undefined, expected: string): boolean {
  const candidateBytes = Buffer.from(candidate ?? "", "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return (
    candidateBytes.length === expectedBytes.length &&
    timingSafeEqual(candidateBytes, expectedBytes)
  );
}

function bearerToken(request: Request): string | undefined {
  const authorization = request.header("authorization");
  return authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
}

function requestOrigin(request: Request): string | undefined {
  const origin = request.header("origin");
  return origin !== undefined && hasSameOrigin(request.headers)
    ? origin
    : undefined;
}

export interface RemoteLaunchRuntimeCredentials {
  readonly nonce: string;
  readonly token: string;
}

export interface RemoteLaunchEndpointOptions {
  readonly accessConfig: () => AccessConfig | undefined;
  readonly runtimeCredentials: RemoteLaunchRuntimeCredentials | undefined;
  readonly tickets?: RemoteLaunchTicketStore;
}

/**
 * Attach the private local minting surface and the browser-facing redemption
 * surface. Minting requires the two credentials from the owner-only runtime
 * file; redemption returns only a one-use WebSocket launch capability.
 */
export function attachRemoteLaunchEndpoint(
  app: Express,
  options: RemoteLaunchEndpointOptions,
): RemoteLaunchTicketStore {
  const tickets = options.tickets ?? new RemoteLaunchTicketStore();
  const parseJson = express.json({ limit: "1kb", strict: true });

  app.post(REMOTE_LAUNCH_TICKET_MINT_PATH, parseJson, (request, response) => {
    const config = options.accessConfig();
    const runtime = options.runtimeCredentials;
    const origin = requestOrigin(request);
    const body = request.body as { origin?: unknown } | null;
    if (
      config === undefined ||
      !config.loopback ||
      config.token === undefined ||
      runtime === undefined ||
      !isLoopbackHost(request.socket.remoteAddress ?? "") ||
      origin === undefined ||
      !isAllowedOrigin(config, origin) ||
      !secretsMatch(config.token, runtime.token) ||
      !secretsMatch(bearerToken(request), runtime.token) ||
      !secretsMatch(request.header("x-browser-tty-nonce"), runtime.nonce)
    ) {
      response.status(403).type("text/plain").send("forbidden");
      return;
    }
    if (
      body === null ||
      typeof body !== "object" ||
      Object.keys(body).length !== 1 ||
      body.origin !== origin
    ) {
      response.status(400).type("text/plain").send("invalid request");
      return;
    }

    response.status(201).json(tickets.issue(origin, config.windowOrigin !== undefined));
  });

  app.post(REMOTE_LAUNCH_TICKET_REDEEM_PATH, parseJson, (request, response) => {
    const config = options.accessConfig();
    const origin = requestOrigin(request);
    const body = request.body as { ticket?: unknown } | null;
    if (
      config === undefined ||
      !config.loopback ||
      config.token === undefined ||
      origin === undefined ||
      !isAllowedOrigin(config, origin)
    ) {
      response.status(403).type("text/plain").send("forbidden");
      return;
    }
    if (
      body === null ||
      typeof body !== "object" ||
      Object.keys(body).length !== 1 ||
      !("ticket" in body)
    ) {
      response.status(400).type("text/plain").send("invalid request");
      return;
    }
    const launch = tickets.redeem(body.ticket, origin);
    if (launch === undefined) {
      response.status(403).type("text/plain").send("invalid ticket");
      return;
    }

    // The browser receives only narrowly scoped HttpOnly appearance cookies;
    // the gateway-wide bearer is never returned to page JavaScript.
    response.append(
      "Set-Cookie",
      [...appearanceCookieHeaders(config.token, new URL(origin).protocol === "https:")],
    );
    response.json(launch);
  });

  return tickets;
}

export type RemoteLaunchUpgradeAuthorization =
  | { readonly kind: "absent" }
  | { readonly kind: "denied" }
  | { readonly kind: "allowed" };

function hasGatewayBearerProtocol(
  value: string | string[] | undefined,
): boolean {
  if (typeof value !== "string") return Array.isArray(value);
  return value
    .split(",")
    .some((component) => component.trim().startsWith("browser-tty.auth."));
}

/** Atomically consume an origin-bound launch capability at upgrade time. */
export function authorizeRemoteLaunchUpgrade(
  request: IncomingMessage,
  config: AccessConfig,
  tickets: RemoteLaunchTicketStore,
): RemoteLaunchUpgradeAuthorization {
  const host = Array.isArray(request.headers.host)
    ? undefined
    : request.headers.host;
  if (request.url === undefined || host === undefined) return { kind: "absent" };
  let parameters: URLSearchParams;
  try {
    parameters = new URL(request.url, `http://${host}`).searchParams;
  } catch {
    return { kind: "absent" };
  }
  const launchTokens = parameters.getAll(REMOTE_LAUNCH_QUERY_KEY);
  if (launchTokens.length === 0) return { kind: "absent" };
  if (
    launchTokens.length !== 1 ||
    parameters.has(NEW_SESSION_LAUNCH_QUERY_KEY) ||
    parameters.has("sessionId") ||
    parameters.has("sessionCapability") ||
    !config.loopback ||
    hasGatewayBearerProtocol(request.headers["sec-websocket-protocol"]) ||
    !hasSameOrigin(request.headers)
  ) {
    return { kind: "denied" };
  }
  const origin = Array.isArray(request.headers.origin)
    ? undefined
    : request.headers.origin;
  if (origin === undefined || !isAllowedOrigin(config, origin)) {
    return { kind: "denied" };
  }
  return tickets.consumeLaunch(launchTokens[0], origin)
    ? { kind: "allowed" }
    : { kind: "denied" };
}
