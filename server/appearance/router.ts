import { timingSafeEqual } from "node:crypto";
import { isAllowedOrigin } from "../access-config.js";
import type { Application, Request, Response } from "express";
import {
  projectLegacyPublicAppearanceCatalog,
  type LegacyPublicAppearanceCatalog,
  type PublicAppearanceCatalog,
  type PublicAppearanceSnapshot,
} from "../../shared/appearance-protocol.js";
import type { RegisteredAppearanceAsset } from "./asset-registry.js";
import { encodeTokenProtocol } from "../websocket-policy.js";
import {
  appearanceCookie,
  appearanceCookieHeaders,
} from "./auth-cookie.js";
import type {
  AppearanceAssetLease,
  AppearanceManager,
} from "./manager.js";

const REVISION = /^[a-f0-9]{64}$/u;
const ASSET_ID = /^[a-f0-9]{64}$/u;
const SSE_HEARTBEAT_MILLISECONDS = 20_000;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const APPEARANCE_AUTH_ENDPOINT = "/api/v1/appearance/auth";
const LEGACY_APPEARANCE_CATALOG_ENDPOINT = "/api/v1/appearance/catalog";
const APPEARANCE_CATALOG_ENDPOINT = "/api/v2/appearance/catalog";

export interface AppearanceRouteAccess {
  readonly windowOrigin?: string;
  readonly allowedOrigins: readonly string[];
  readonly loopback: boolean;
  readonly token: string | undefined;
}

type AppearanceAccessProvider = () => AppearanceRouteAccess | undefined;

interface ByteRange {
  readonly start: number;
  readonly end: number;
}

function parseByteRange(value: string, size: number): ByteRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value.trim());
  if (match === null) return undefined;
  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (startText === "" && endText === "") return undefined;
  if (startText === "") {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return undefined;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startText);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return undefined;
  const requestedEnd = endText === "" ? size - 1 : Number(endText);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return undefined;
  return { start, end: Math.min(requestedEnd, size - 1) };
}

function noPathNotFound(response: Response): void {
  response.status(404).type("text/plain").send("appearance asset not found");
}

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

function bearerTokenMatches(request: Request, expected: string): boolean {
  const candidate = bearerToken(request);
  // Keep the original ASCII bearer form for scripts and existing deployments,
  // while browsers use the protocol-prefixed base64url form so every valid
  // UTF-8 token (including whitespace and non-Latin text) is header-safe.
  return (
    secretsMatch(candidate, expected) ||
    secretsMatch(candidate, encodeTokenProtocol(expected))
  );
}

function requestCookie(request: Request, name: string): string | undefined {
  const header = request.header("cookie");
  if (header === undefined) return undefined;
  for (const component of header.split(";")) {
    const separator = component.indexOf("=");
    if (separator < 0 || component.slice(0, separator).trim() !== name) continue;
    return component.slice(separator + 1).trim();
  }
  return undefined;
}

function requestOriginAllowed(
  request: Request,
  access: AppearanceRouteAccess,
): boolean {
  if (access.allowedOrigins.length === 0) return true;
  const origin = request.header("origin");
  if (origin !== undefined) return isAllowedOrigin(access, origin);
  const host = request.header("host");
  if (host === undefined) return false;
  return isAllowedOrigin(access, `http://${host}`) || access.allowedOrigins.some((allowed) => new URL(allowed).host === host);
}

function requestUsesSecureOrigin(
  request: Request,
  access: AppearanceRouteAccess,
): boolean {
  const origin = request.header("origin");
  if (origin !== undefined && isAllowedOrigin(access, origin)) {
    return new URL(origin).protocol === "https:";
  }
  const host = request.header("host");
  const matched = access.allowedOrigins.find((allowed) =>
    host !== undefined && new URL(allowed).host === host
  );
  return matched !== undefined && new URL(matched).protocol === "https:";
}

function appearanceRequestAuthorized(
  request: Request,
  access: AppearanceRouteAccess,
): boolean {
  if (!requestOriginAllowed(request, access)) return false;
  if (access.token === undefined) return true;
  const cookie = appearanceCookie(access.token);
  return (
    bearerTokenMatches(request, access.token) ||
    secretsMatch(requestCookie(request, cookie.name), cookie.value)
  );
}

function authorizeAppearanceRequest(
  request: Request,
  response: Response,
  accessProvider: AppearanceAccessProvider,
): boolean {
  const access = accessProvider();
  if (access === undefined) {
    response.status(503).type("text/plain").send("appearance unavailable");
    return false;
  }
  if (appearanceRequestAuthorized(request, access)) return true;
  response.status(403).type("text/plain").send("forbidden");
  return false;
}

function setAssetHeaders(
  response: Response,
  asset: RegisteredAppearanceAsset,
): void {
  response.removeHeader("Access-Control-Allow-Origin");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Cache-Control", "private, max-age=31536000, immutable");
  response.setHeader("Vary", "Cookie, Authorization");
  response.setHeader("Content-Type", asset.mimeType);
  response.setHeader("Content-Disposition", "inline");
  response.setHeader("ETag", `"${asset.id}"`);
}

async function serveAsset(
  request: Request,
  response: Response,
  lease: AppearanceAssetLease,
): Promise<void> {
  try {
    const asset = lease.asset;
    setAssetHeaders(response, asset);
    if (request.header("if-none-match") === `"${asset.id}"`) {
      lease.release();
      response.status(304).end();
      return;
    }

    const isVideo = asset.mimeType.startsWith("video/");
    if (isVideo) response.setHeader("Accept-Ranges", "bytes");
    let start = 0;
    let end = asset.bytes - 1;
    const requestedRange = request.header("range");
    if (isVideo && requestedRange !== undefined) {
      const range = parseByteRange(requestedRange, asset.bytes);
      if (range === undefined) {
        lease.release();
        response.setHeader("Content-Range", `bytes */${asset.bytes}`);
        response.status(416).end();
        return;
      }
      start = range.start;
      end = range.end;
      response.status(206);
      response.setHeader(
        "Content-Range",
        `bytes ${start}-${end}/${asset.bytes}`,
      );
    }
    response.setHeader("Content-Length", String(end - start + 1));
    if (request.method === "HEAD") {
      lease.release();
      response.end();
      return;
    }
    const stream = lease.createReadStream(start, end);
    const release = () => lease.release();
    stream.once("end", release);
    stream.once("close", release);
    stream.once("error", release);
    stream.on("error", (error) => response.destroy(error));
    response.once("close", () => stream.destroy());
    stream.pipe(response);
  } catch (error) {
    lease.release();
    throw error;
  }
}

function writeAppearanceEvent(
  response: Response,
  snapshot: PublicAppearanceSnapshot,
): void {
  response.write(`id: ${snapshot.revision}\n`);
  response.write("event: appearance\n");
  response.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  if (response.writableLength > MAX_SSE_BUFFER_BYTES) response.destroy();
}

function writeAppearanceCatalogEvent(
  response: Response,
  catalog: PublicAppearanceCatalog | LegacyPublicAppearanceCatalog,
): void {
  response.write(`id: ${catalog.revision}\n`);
  response.write("event: appearance-catalog\n");
  response.write(`data: ${JSON.stringify(catalog)}\n\n`);
  if (response.writableLength > MAX_SSE_BUFFER_BYTES) response.destroy();
}

function initializeEventStream(response: Response): void {
  response.status(200);
  response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Accel-Buffering", "no");
  response.flushHeaders();
}

/** Attach the only browser-visible appearance surfaces to an Express app. */
export function attachAppearanceRoutes(
  app: Pick<Application, "get" | "post">,
  manager: AppearanceManager,
  accessProvider: AppearanceAccessProvider,
): void {
  const attachCatalogRoutes = (
    endpoint: string,
    project: (
      catalog: PublicAppearanceCatalog,
    ) => PublicAppearanceCatalog | LegacyPublicAppearanceCatalog,
  ): void => {
    app.get(endpoint, (request, response) => {
      if (!authorizeAppearanceRequest(request, response, accessProvider)) {
        return;
      }
      const catalog = project(manager.catalog);
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("ETag", `"${catalog.revision}"`);
      if (request.header("if-none-match") === `"${catalog.revision}"`) {
        response.status(304).end();
        return;
      }
      response.type("application/json").send(catalog);
    });

    app.get(`${endpoint}/events`, (request, response) => {
      if (!authorizeAppearanceRequest(request, response, accessProvider)) {
        return;
      }
      initializeEventStream(response);
      const unsubscribe = manager.subscribeCatalog(
        (catalog) => writeAppearanceCatalogEvent(response, project(catalog)),
        true,
      );
      const unsubscribeClose = manager.onClose(() => response.end());
      const heartbeat = setInterval(() => {
        if (!response.destroyed) response.write(": keepalive\n\n");
      }, SSE_HEARTBEAT_MILLISECONDS);
      heartbeat.unref?.();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearInterval(heartbeat);
        unsubscribe();
        unsubscribeClose();
      };
      response.once("close", finish);
    });
  };

  app.post(APPEARANCE_AUTH_ENDPOINT, (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const access = accessProvider();
    if (access === undefined) {
      response.status(503).type("text/plain").send("appearance unavailable");
      return;
    }
    if (!requestOriginAllowed(request, access)) {
      response.status(403).type("text/plain").send("forbidden");
      return;
    }
    if (access.token === undefined) {
      response.status(204).end();
      return;
    }
    if (!bearerTokenMatches(request, access.token)) {
      const cookie = appearanceCookie(access.token);
      if (secretsMatch(requestCookie(request, cookie.name), cookie.value)) {
        response.status(204).end();
        return;
      }
      response.status(403).type("text/plain").send("forbidden");
      return;
    }
    const cookies = appearanceCookieHeaders(
      access.token,
      requestUsesSecureOrigin(request, access),
    );
    response.append("Set-Cookie", [...cookies]);
    response.status(204).end();
  });

  app.get("/api/v1/appearance", (request, response) => {
    // Preserve the original v1 surface for already-loaded clients during a
    // gateway hot swap. It exposes only the configured default projection.
    const access = accessProvider();
    if (access === undefined) {
      response.status(503).type("text/plain").send("appearance unavailable");
      return;
    }
    if (!requestOriginAllowed(request, access)) {
      response.status(403).type("text/plain").send("forbidden");
      return;
    }
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("ETag", `"${manager.snapshot.revision}"`);
    if (request.header("if-none-match") === `"${manager.snapshot.revision}"`) {
      response.status(304).end();
      return;
    }
    response.type("application/json").send(manager.snapshot);
  });

  app.get("/api/v1/appearance/events", (request, response) => {
    const access = accessProvider();
    if (access === undefined) {
      response.status(503).type("text/plain").send("appearance unavailable");
      return;
    }
    if (!requestOriginAllowed(request, access)) {
      response.status(403).type("text/plain").send("forbidden");
      return;
    }
    initializeEventStream(response);
    const unsubscribe = manager.subscribe(
      (snapshot) => writeAppearanceEvent(response, snapshot),
      true,
    );
    const unsubscribeClose = manager.onClose(() => response.end());
    const heartbeat = setInterval(() => {
      if (!response.destroyed) response.write(": keepalive\n\n");
    }, SSE_HEARTBEAT_MILLISECONDS);
    heartbeat.unref?.();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearInterval(heartbeat);
      unsubscribe();
      unsubscribeClose();
    };
    response.once("close", finish);
  });

  attachCatalogRoutes(LEGACY_APPEARANCE_CATALOG_ENDPOINT, (catalog) =>
    projectLegacyPublicAppearanceCatalog(catalog, "http://127.0.0.1/"),
  );
  attachCatalogRoutes(APPEARANCE_CATALOG_ENDPOINT, (catalog) => catalog);

  app.get(
    "/api/v1/appearance/assets/:revision/:assetId",
    async (request, response) => {
      const revision = request.params.revision;
      const assetId = request.params.assetId;
      if (
        typeof revision !== "string" ||
        typeof assetId !== "string" ||
        !REVISION.test(revision) ||
        !ASSET_ID.test(assetId)
      ) {
        noPathNotFound(response);
        return;
      }
      const access = accessProvider();
      if (
        access === undefined ||
        !appearanceRequestAuthorized(request, access)
      ) {
        response.status(access === undefined ? 503 : 403)
          .type("text/plain")
          .send(access === undefined ? "appearance unavailable" : "forbidden");
        return;
      }
      const lease = manager.acquireAsset(revision, assetId);
      if (lease === undefined) {
        noPathNotFound(response);
        return;
      }
      await serveAsset(request, response, lease);
    },
  );
}

export { APPEARANCE_AUTH_ENDPOINT, parseByteRange };
