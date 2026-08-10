import { isIP } from "node:net";

export const DEFAULT_MAX_SESSIONS = 4;
export const MIN_MAX_SESSIONS = 1;
export const MAX_MAX_SESSIONS = 32;
export const MIN_TOKEN_BYTES = 16;
export const MAX_TOKEN_BYTES = 8 * 1024;

export interface ListenAddress {
  host: string;
  port: number;
}

export interface AccessConfig {
  readonly allowedOrigins: readonly string[];
  readonly token: string | undefined;
  readonly maxSessions: number;
  readonly loopback: boolean;
}

export class AccessConfigError extends Error {
  override readonly name = "AccessConfigError";
}

function hostWithoutBrackets(host: string): string {
  const trimmed = host.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1)
    : trimmed;
}

export function isLoopbackHost(host: string): boolean {
  const candidate = hostWithoutBrackets(host).toLowerCase();
  if (candidate === "localhost") {
    return true;
  }

  if (isIP(candidate) === 4) {
    return candidate.split(".", 1)[0] === "127";
  }

  if (isIP(candidate) === 6) {
    try {
      return new URL(`http://[${candidate}]`).hostname === "[::1]";
    } catch {
      return false;
    }
  }

  return false;
}

function defaultLoopbackOrigin(address: ListenAddress): string {
  const host = hostWithoutBrackets(address.host);
  const authority = isIP(host) === 6 ? `[${host}]` : host;

  try {
    return new URL(`http://${authority}:${address.port}`).origin;
  } catch {
    throw new AccessConfigError("The configured listen address is invalid.");
  }
}

function parseAllowedOrigin(value: unknown, index: number): string {
  const description =
    `BROWSER_TTY_ALLOWED_ORIGINS[${index}] must be a canonical ` +
    "HTTP or HTTPS origin without credentials, a path, query, or fragment.";

  if (typeof value !== "string") {
    throw new AccessConfigError(description);
  }

  try {
    const parsed = new URL(value);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      parsed.origin !== value
    ) {
      throw new AccessConfigError(description);
    }

    return parsed.origin;
  } catch (error) {
    if (error instanceof AccessConfigError) {
      throw error;
    }
    throw new AccessConfigError(description);
  }
}

function parseAllowedOrigins(value: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new AccessConfigError(
      "BROWSER_TTY_ALLOWED_ORIGINS must be a JSON array of canonical origins.",
    );
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new AccessConfigError(
      "BROWSER_TTY_ALLOWED_ORIGINS must be a nonempty JSON array of canonical origins.",
    );
  }

  return Object.freeze([
    ...new Set(parsed.map((origin, index) => parseAllowedOrigin(origin, index))),
  ]);
}

function readMaxSessions(value: string | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_SESSIONS;
  }

  const parsed = Number(value);
  if (
    !/^[0-9]+$/.test(value) ||
    !Number.isInteger(parsed) ||
    parsed < MIN_MAX_SESSIONS ||
    parsed > MAX_MAX_SESSIONS
  ) {
    throw new AccessConfigError(
      `BROWSER_TTY_MAX_SESSIONS must be an integer from ${MIN_MAX_SESSIONS} to ${MAX_MAX_SESSIONS}.`,
    );
  }

  return parsed;
}

export function readAccessConfig(
  address: ListenAddress,
  environment: NodeJS.ProcessEnv = process.env,
): AccessConfig {
  const loopback = isLoopbackHost(address.host);
  const configuredOrigins = environment.BROWSER_TTY_ALLOWED_ORIGINS;
  const allowedOrigins =
    configuredOrigins === undefined
      ? loopback
        ? Object.freeze([defaultLoopbackOrigin(address)])
        : undefined
      : parseAllowedOrigins(configuredOrigins);
  const configuredToken = environment.BROWSER_TTY_TOKEN;
  const token = configuredToken?.trim() ? configuredToken : undefined;

  if (token !== undefined) {
    const tokenBytes = Buffer.byteLength(token, "utf8");
    if (tokenBytes < MIN_TOKEN_BYTES || tokenBytes > MAX_TOKEN_BYTES) {
      throw new AccessConfigError(
        `BROWSER_TTY_TOKEN must be between ${MIN_TOKEN_BYTES} and ${MAX_TOKEN_BYTES} UTF-8 bytes.`,
      );
    }
  }

  if (!loopback && allowedOrigins === undefined) {
    throw new AccessConfigError(
      "A non-loopback deployment requires BROWSER_TTY_ALLOWED_ORIGINS.",
    );
  }
  if (!loopback && token === undefined) {
    throw new AccessConfigError(
      "A non-loopback deployment requires a nonempty BROWSER_TTY_TOKEN.",
    );
  }

  return Object.freeze({
    allowedOrigins: allowedOrigins ?? Object.freeze([]),
    token,
    maxSessions: readMaxSessions(environment.BROWSER_TTY_MAX_SESSIONS),
    loopback,
  });
}
