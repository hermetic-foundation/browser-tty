import type { Application, Request, Response } from "express";
import type { PublicAppearanceSnapshot } from "../../shared/appearance-protocol.js";
import type { RegisteredAppearanceAsset } from "./asset-registry.js";
import type {
  AppearanceAssetLease,
  AppearanceManager,
} from "./manager.js";

const REVISION = /^[a-f0-9]{64}$/u;
const ASSET_ID = /^[a-f0-9]{64}$/u;
const SSE_HEARTBEAT_MILLISECONDS = 20_000;
const MAX_SSE_BUFFER_BYTES = 1024 * 1024;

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

function setAssetHeaders(
  response: Response,
  asset: RegisteredAppearanceAsset,
): void {
  response.removeHeader("Access-Control-Allow-Origin");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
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

/** Attach the only browser-visible appearance surfaces to an Express app. */
export function attachAppearanceRoutes(
  app: Pick<Application, "get">,
  manager: AppearanceManager,
): void {
  app.get("/api/v1/appearance", (request, response) => {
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

  app.get("/api/v1/appearance/events", (_request, response) => {
    response.status(200);
    response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Accel-Buffering", "no");
    response.flushHeaders();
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
      const lease = manager.acquireAsset(revision, assetId);
      if (lease === undefined) {
        noPathNotFound(response);
        return;
      }
      await serveAsset(request, response, lease);
    },
  );
}

export { parseByteRange };
