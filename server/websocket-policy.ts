import { createHash, timingSafeEqual } from "node:crypto";
import type { AccessConfig } from "./access-config.js";
import { isAllowedOrigin } from "./access-config.js";

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? undefined : value;
}

export type WebSocketAccessDenyReason =
  | "invalid-host"
  | "invalid-origin"
  | "origin-not-allowed"
  | "host-origin-mismatch"
  | "invalid-token";

export type WebSocketAccessDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: WebSocketAccessDenyReason };

export interface WebSocketAccessHeaders {
  readonly host?: string | string[] | undefined;
  readonly origin?: string | string[] | undefined;
  readonly "sec-websocket-protocol"?: string | string[] | undefined;
}

export interface WebSocketAccessRequest {
  readonly url?: string;
  readonly headers: WebSocketAccessHeaders;
}

function requestOrigin(
  value: string | string[] | undefined,
): URL | undefined {
  const header = singleHeader(value);
  if (!header) {
    return undefined;
  }

  try {
    const parsed = new URL(header);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      parsed.origin !== header
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function hostMatchesOrigin(
  hostHeader: string | string[] | undefined,
  origin: URL,
): boolean {
  const host = singleHeader(hostHeader);
  if (!host) {
    return false;
  }

  try {
    const parsed = new URL(`${origin.protocol}//${host}`);
    return (
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.host === origin.host
    );
  } catch {
    return false;
  }
}

export function isTerminalUpgradePath(
  requestUrl: string | undefined,
  hostHeader: string | string[] | undefined,
): boolean {
  const host = singleHeader(hostHeader);
  if (!requestUrl || !host) {
    return false;
  }

  try {
    return new URL(requestUrl, `http://${host}`).pathname === "/terminal";
  } catch {
    return false;
  }
}

export function hasSameOrigin(headers: WebSocketAccessHeaders): boolean {
  const origin = requestOrigin(headers.origin);
  return origin !== undefined && hostMatchesOrigin(headers.host, origin);
}

function tokenDigest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function encodeTokenProtocol(token: string): string {
  return `browser-tty.auth.${Buffer.from(token, "utf8").toString("base64url")}`;
}

export function validateRequestToken(
  protocolHeader: string | string[] | undefined,
  expectedToken: string | undefined,
): boolean {
  if (expectedToken === undefined) {
    return true;
  }

  const header = singleHeader(protocolHeader);
  const candidates = header
    ?.split(",")
    .map((value) => value.trim())
    .filter((value) => value.startsWith("browser-tty.auth.")) ?? [];
  const candidate = candidates.length === 1 ? (candidates[0] ?? "") : "";
  const matches = timingSafeEqual(
    tokenDigest(candidate),
    tokenDigest(encodeTokenProtocol(expectedToken)),
  );
  return candidates.length === 1 && matches;
}

export function evaluateWebSocketAccess(
  request: WebSocketAccessRequest,
  config: AccessConfig,
): WebSocketAccessDecision {
  const host = singleHeader(request.headers.host);
  if (!host) {
    return { allow: false, reason: "invalid-host" };
  }

  const origin = requestOrigin(request.headers.origin);
  if (!origin) {
    return { allow: false, reason: "invalid-origin" };
  }

  if (!isAllowedOrigin(config, origin.origin)) {
    return { allow: false, reason: "origin-not-allowed" };
  }

  if (!hostMatchesOrigin(host, origin)) {
    return { allow: false, reason: "host-origin-mismatch" };
  }

  if (
    !validateRequestToken(
      request.headers["sec-websocket-protocol"],
      config.token,
    )
  ) {
    return { allow: false, reason: "invalid-token" };
  }

  return { allow: true };
}
