import { createHash } from "node:crypto";
import {
  open,
  opendir,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { TextDecoder } from "node:util";
import {
  APPEARANCE_BUNDLE_VERSION,
  AppearanceBundleSchemaError,
  parseAppearanceBundleManifest,
  validateAppearanceBundleId,
  type AppearanceBundleKind,
  type BackgroundBundleManifest,
  type FontBundleManifest,
  type FontFaceName,
  type ThemeBundleManifest,
  type ProceduralBackgroundBackend,
} from "./bundle-schema.js";
import {
  AppearanceImageMetadataError,
  inspectStaticAppearanceImage,
  type AppearanceImageFormat,
} from "./image-metadata.js";

export const APPEARANCE_ASSET_URL_PREFIX = "/api/v1/appearance/assets/";
export const MAX_APPEARANCE_DATA_ROOTS = 128;
export const MAX_APPEARANCE_DIRECTORY_ENTRIES = 256;
export const MAX_APPEARANCE_BUNDLES = 384;
export const MAX_APPEARANCE_MANIFEST_BYTES = 64 * 1024;
export const MAX_APPEARANCE_REGISTERED_ASSETS = 1024;
export const MAX_APPEARANCE_ASSET_BYTES = 128 * 1024 * 1024;
export const MAX_APPEARANCE_IMAGE_ASSET_BYTES = 32 * 1024 * 1024;
export const MAX_APPEARANCE_TOTAL_ASSET_BYTES = 512 * 1024 * 1024;

const MANIFEST_NAMES: Readonly<Record<AppearanceBundleKind, string>> =
  Object.freeze({
    font: "font.toml",
    background: "background.toml",
    theme: "theme.toml",
  });
const CATEGORY_NAMES: Readonly<Record<AppearanceBundleKind, string>> =
  Object.freeze({
    font: "fonts",
    background: "backgrounds",
    theme: "themes",
  });
const KINDS: readonly AppearanceBundleKind[] = Object.freeze([
  "font",
  "background",
  "theme",
]);

type AssetFormat =
  | "woff2"
  | "png"
  | "jpeg"
  | "webp"
  | "gif"
  | "webm"
  | "mp4";

const IMAGE_FORMATS = new Set<AssetFormat>([
  "gif",
  "jpeg",
  "png",
  "webp",
]);

function isImageFormat(format: AssetFormat): format is AppearanceImageFormat {
  return IMAGE_FORMATS.has(format);
}

interface AssetType {
  readonly format: AssetFormat;
  readonly mimeType: string;
}

const ASSET_TYPES: Readonly<Record<string, AssetType>> = Object.freeze({
  ".woff2": Object.freeze({ format: "woff2", mimeType: "font/woff2" }),
  ".png": Object.freeze({ format: "png", mimeType: "image/png" }),
  ".jpg": Object.freeze({ format: "jpeg", mimeType: "image/jpeg" }),
  ".jpeg": Object.freeze({ format: "jpeg", mimeType: "image/jpeg" }),
  ".webp": Object.freeze({ format: "webp", mimeType: "image/webp" }),
  ".gif": Object.freeze({ format: "gif", mimeType: "image/gif" }),
  ".webm": Object.freeze({ format: "webm", mimeType: "video/webm" }),
  ".mp4": Object.freeze({ format: "mp4", mimeType: "video/mp4" }),
});

export type AppearanceAssetId = string;

export interface PublicAppearanceAsset {
  readonly id: AppearanceAssetId;
  readonly url: string;
  readonly mimeType: string;
  readonly bytes: number;
}

export interface RegisteredAppearanceAsset extends PublicAppearanceAsset {
  /** Server-private canonical path. Never serialize this object to a client. */
  readonly canonicalPath: string;
  readonly device: number;
  readonly inode: number;
  readonly modifiedMilliseconds: number;
}

export interface PublicFontBundle {
  readonly id: string;
  readonly faces: Readonly<Record<FontFaceName, PublicAppearanceAsset>>;
}

export type PublicBackgroundBundle =
  | { readonly id: string; readonly type: "solid"; readonly color: string }
  | {
      readonly id: string;
      readonly type: "image";
      readonly asset: PublicAppearanceAsset;
    }
  | {
      readonly id: string;
      readonly type: "video";
      readonly asset: PublicAppearanceAsset;
      readonly muted: true;
      readonly poster?: PublicAppearanceAsset;
    }
  | {
      readonly id: string;
      readonly type: "procedural";
      readonly preset: "aurora";
      readonly backend: ProceduralBackgroundBackend;
    };

export interface PublicThemeBundle {
  readonly id: string;
  readonly foreground: string;
  readonly background: string;
  readonly cursor: string;
  readonly muted: string;
  readonly border: string;
  readonly palette: readonly string[];
}

export interface PublicAppearanceAssetRegistry {
  readonly version: typeof APPEARANCE_BUNDLE_VERSION;
  readonly revision: string;
  readonly fonts: readonly PublicFontBundle[];
  readonly backgrounds: readonly PublicBackgroundBundle[];
  readonly themes: readonly PublicThemeBundle[];
}

export type AppearanceAssetRegistryErrorCode =
  | "asset-invalid"
  | "asset-limit"
  | "bundle-invalid"
  | "bundle-limit"
  | "discovery-failed"
  | "manifest-invalid";

export class AppearanceAssetRegistryError extends Error {
  override readonly name = "AppearanceAssetRegistryError";

  public constructor(
    readonly code: AppearanceAssetRegistryErrorCode,
    message: string,
    readonly sourcePath?: string,
    options: { readonly cause?: unknown } = {},
  ) {
    super(`${sourcePath === undefined ? "" : `${sourcePath}: `}${message}`, {
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
  }
}

function publicAsset(
  state: MutableRegistryState,
  asset: RegisteredAppearanceAsset,
): PublicAppearanceAsset {
  return Object.freeze({
    id: asset.id,
    get url() {
      return `${APPEARANCE_ASSET_URL_PREFIX}${state.revision.value}/${asset.id}`;
    },
    mimeType: asset.mimeType,
    bytes: asset.bytes,
  });
}

export class AppearanceAssetRegistry {
  readonly #assets: ReadonlyMap<AppearanceAssetId, RegisteredAppearanceAsset>;

  public constructor(
    readonly publicSnapshot: PublicAppearanceAssetRegistry,
    assets: ReadonlyMap<AppearanceAssetId, RegisteredAppearanceAsset>,
  ) {
    this.#assets = new Map(assets);
    Object.freeze(this);
  }

  public getAsset(id: string): RegisteredAppearanceAsset | undefined {
    return this.#assets.get(id as AppearanceAssetId);
  }

  public get assetCount(): number {
    return this.#assets.size;
  }
}

/**
 * Open and re-verify one registered asset for long-lived serving.
 *
 * Keeping this descriptor open pins the verified inode across an atomic
 * replacement or unlink. The caller owns the returned handle.
 */
export async function openVerifiedAppearanceAsset(
  asset: RegisteredAppearanceAsset,
): Promise<FileHandle> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(asset.canonicalPath, "r");
    const before = await handle.stat();
    if (!before.isFile() || before.size !== asset.bytes) {
      throw new AppearanceAssetRegistryError(
        "asset-invalid",
        "selected asset no longer matches its registered size",
        asset.canonicalPath,
      );
    }
    const hash = createHash("sha256");
    hash.update(asset.mimeType, "utf8");
    hash.update(Buffer.from([0]));
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < before.size) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, before.size - position),
        position,
      );
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await handle.stat();
    if (
      position !== before.size ||
      after.size !== before.size ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.mtimeMs !== before.mtimeMs ||
      hash.digest("hex") !== asset.id
    ) {
      throw new AppearanceAssetRegistryError(
        "asset-invalid",
        "selected asset changed before it could be retained",
        asset.canonicalPath,
      );
    }
    return handle;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (error instanceof AppearanceAssetRegistryError) throw error;
    throw new AppearanceAssetRegistryError(
      "asset-invalid",
      "could not retain selected asset",
      asset.canonicalPath,
      { cause: error },
    );
  }
}

interface MutableRegistryState {
  readonly assets: Map<AppearanceAssetId, RegisteredAppearanceAsset>;
  readonly assetCache: Map<string, RegisteredAppearanceAsset>;
  readonly revision: { value: string };
  bundleCount: number;
  totalAssetBytes: number;
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

async function canonicalDirectory(path: string): Promise<string | undefined> {
  let canonical: string;
  try {
    canonical = await realpath(path);
  } catch (error) {
    if (errno(error) === "ENOENT") return undefined;
    throw new AppearanceAssetRegistryError(
      "discovery-failed",
      "could not resolve data directory",
      path,
      { cause: error },
    );
  }
  let status;
  try {
    status = await stat(canonical);
  } catch (error) {
    throw new AppearanceAssetRegistryError(
      "discovery-failed",
      "could not inspect data directory",
      canonical,
      { cause: error },
    );
  }
  if (!status.isDirectory()) {
    throw new AppearanceAssetRegistryError(
      "discovery-failed",
      "data path must be a directory",
      canonical,
    );
  }
  return canonical;
}

async function directoryEntries(path: string): Promise<string[]> {
  const entries: string[] = [];
  let directory;
  try {
    directory = await opendir(path);
    for await (const entry of directory) {
      entries.push(entry.name);
      if (entries.length > MAX_APPEARANCE_DIRECTORY_ENTRIES) {
        throw new AppearanceAssetRegistryError(
          "bundle-limit",
          `directory contains more than ${MAX_APPEARANCE_DIRECTORY_ENTRIES} entries`,
          path,
        );
      }
    }
  } catch (error) {
    if (error instanceof AppearanceAssetRegistryError) throw error;
    throw new AppearanceAssetRegistryError(
      "discovery-failed",
      "could not enumerate bundle directory",
      path,
      { cause: error },
    );
  } finally {
    await directory?.close().catch(() => undefined);
  }
  return entries.toSorted();
}

async function canonicalManifest(
  bundlePath: string,
  manifestName: string,
): Promise<string | undefined> {
  const path = join(bundlePath, manifestName);
  try {
    return await realpath(path);
  } catch (error) {
    if (errno(error) === "ENOENT" || errno(error) === "ENOTDIR") return undefined;
    throw new AppearanceAssetRegistryError(
      "discovery-failed",
      "could not resolve bundle manifest",
      path,
      { cause: error },
    );
  }
}

async function readManifest(path: string): Promise<string> {
  let handle;
  try {
    handle = await open(path, "r");
    const status = await handle.stat();
    if (!status.isFile()) {
      throw new AppearanceAssetRegistryError(
        "manifest-invalid",
        "manifest must be a regular file",
        path,
      );
    }
    if (status.size > MAX_APPEARANCE_MANIFEST_BYTES) {
      throw new AppearanceAssetRegistryError(
        "manifest-invalid",
        `manifest exceeds ${MAX_APPEARANCE_MANIFEST_BYTES} bytes`,
        path,
      );
    }
    const buffer = Buffer.allocUnsafe(MAX_APPEARANCE_MANIFEST_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_APPEARANCE_MANIFEST_BYTES) {
      throw new AppearanceAssetRegistryError(
        "manifest-invalid",
        `manifest exceeds ${MAX_APPEARANCE_MANIFEST_BYTES} bytes`,
        path,
      );
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, length),
      );
    } catch (error) {
      throw new AppearanceAssetRegistryError(
        "manifest-invalid",
        "manifest is not valid UTF-8",
        path,
        { cause: error },
      );
    }
  } catch (error) {
    if (error instanceof AppearanceAssetRegistryError) throw error;
    throw new AppearanceAssetRegistryError(
      "manifest-invalid",
      "could not read bundle manifest",
      path,
      { cause: error },
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function bytesEqual(buffer: Buffer, expected: readonly number[], offset = 0): boolean {
  return expected.every((byte, index) => buffer[offset + index] === byte);
}

function ascii(buffer: Buffer, start: number, end: number): string {
  return buffer.subarray(start, end).toString("ascii");
}

function validAssetSignature(format: AssetFormat, header: Buffer): boolean {
  if (format === "woff2") return ascii(header, 0, 4) === "wOF2";
  if (format === "png") {
    return bytesEqual(header, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
  if (format === "jpeg") return bytesEqual(header, [0xff, 0xd8, 0xff]);
  if (format === "webp") {
    return ascii(header, 0, 4) === "RIFF" && ascii(header, 8, 12) === "WEBP";
  }
  if (format === "gif") {
    const signature = ascii(header, 0, 6);
    return signature === "GIF87a" || signature === "GIF89a";
  }
  if (format === "webm") return bytesEqual(header, [0x1a, 0x45, 0xdf, 0xa3]);
  if (ascii(header, 4, 8) !== "ftyp") return false;
  const brands = ascii(header, 8, Math.min(header.length, 64));
  return !brands.includes("avif") && !brands.includes("avis");
}

function assetType(reference: string): AssetType {
  const type = ASSET_TYPES[extname(reference).toLowerCase()];
  if (type === undefined) {
    throw new AppearanceAssetRegistryError(
      "asset-invalid",
      "asset has an unsupported extension",
      reference,
    );
  }
  return type;
}

async function registerAsset(
  state: MutableRegistryState,
  canonicalBundle: string,
  reference: string,
): Promise<PublicAppearanceAsset> {
  const expectedType = assetType(reference);
  const unresolved = join(canonicalBundle, ...reference.split("/"));
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(unresolved);
  } catch (error) {
    throw new AppearanceAssetRegistryError(
      "asset-invalid",
      "bundle asset does not exist",
      unresolved,
      { cause: error },
    );
  }
  const cacheKey = `${canonicalPath}\u0000${expectedType.mimeType}`;
  const cached = state.assetCache.get(cacheKey);
  if (cached !== undefined) return publicAsset(state, cached);

  let handle;
  try {
    handle = await open(canonicalPath, "r");
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new AppearanceAssetRegistryError(
        "asset-invalid",
        "bundle asset must be a regular file",
        canonicalPath,
      );
    }
    const maximumBytes = isImageFormat(expectedType.format)
      ? MAX_APPEARANCE_IMAGE_ASSET_BYTES
      : MAX_APPEARANCE_ASSET_BYTES;
    if (before.size <= 0 || before.size > maximumBytes) {
      throw new AppearanceAssetRegistryError(
        "asset-limit",
        `bundle asset must contain between 1 and ${maximumBytes} bytes`,
        canonicalPath,
      );
    }
    const hash = createHash("sha256");
    hash.update(expectedType.mimeType, "utf8");
    hash.update(Buffer.from([0]));
    const header = Buffer.allocUnsafe(Math.min(64, before.size));
    const imageChunks = isImageFormat(expectedType.format) ? [] as Buffer[] : undefined;
    let headerLength = 0;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < before.size) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, before.size - position),
        position,
      );
      if (bytesRead === 0) break;
      if (headerLength < header.length) {
        const copied = Math.min(bytesRead, header.length - headerLength);
        chunk.copy(header, headerLength, 0, copied);
        headerLength += copied;
      }
      hash.update(chunk.subarray(0, bytesRead));
      imageChunks?.push(Buffer.from(chunk.subarray(0, bytesRead)));
      position += bytesRead;
    }
    const after = await handle.stat();
    if (
      position !== before.size ||
      after.size !== before.size ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.mtimeMs !== before.mtimeMs
    ) {
      throw new AppearanceAssetRegistryError(
        "asset-invalid",
        "bundle asset changed while it was being registered",
        canonicalPath,
      );
    }
    if (!validAssetSignature(expectedType.format, header.subarray(0, headerLength))) {
      throw new AppearanceAssetRegistryError(
        "asset-invalid",
        `asset contents are not valid for ${expectedType.mimeType}`,
        canonicalPath,
      );
    }
    if (imageChunks !== undefined) {
      try {
        inspectStaticAppearanceImage(
          expectedType.format as AppearanceImageFormat,
          Buffer.concat(imageChunks, before.size),
        );
      } catch (error) {
        if (error instanceof AppearanceImageMetadataError) {
          throw new AppearanceAssetRegistryError(
            error.code === "dimensions" ? "asset-limit" : "asset-invalid",
            error.message,
            canonicalPath,
            { cause: error },
          );
        }
        throw error;
      }
    }
    const id = hash.digest("hex") as AppearanceAssetId;
    const existing = state.assets.get(id);
    if (existing !== undefined) {
      state.assetCache.set(cacheKey, existing);
      return publicAsset(state, existing);
    }
    if (state.assets.size >= MAX_APPEARANCE_REGISTERED_ASSETS) {
      throw new AppearanceAssetRegistryError(
        "asset-limit",
        `registry exceeds ${MAX_APPEARANCE_REGISTERED_ASSETS} assets`,
      );
    }
    if (state.totalAssetBytes + before.size > MAX_APPEARANCE_TOTAL_ASSET_BYTES) {
      throw new AppearanceAssetRegistryError(
        "asset-limit",
        `registry exceeds ${MAX_APPEARANCE_TOTAL_ASSET_BYTES} asset bytes`,
      );
    }
    const registered = Object.freeze({
      id,
      get url() {
        return `${APPEARANCE_ASSET_URL_PREFIX}${state.revision.value}/${id}`;
      },
      mimeType: expectedType.mimeType,
      bytes: before.size,
      canonicalPath,
      device: before.dev,
      inode: before.ino,
      modifiedMilliseconds: before.mtimeMs,
    });
    state.assets.set(id, registered);
    state.assetCache.set(cacheKey, registered);
    state.totalAssetBytes += before.size;
    return publicAsset(state, registered);
  } catch (error) {
    if (error instanceof AppearanceAssetRegistryError) throw error;
    throw new AppearanceAssetRegistryError(
      "asset-invalid",
      "could not register bundle asset",
      canonicalPath,
      { cause: error },
    );
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function publicFontBundle(
  state: MutableRegistryState,
  id: string,
  bundlePath: string,
  manifest: FontBundleManifest,
): Promise<PublicFontBundle> {
  const [regular, bold, italic, boldItalic] = await Promise.all([
    registerAsset(state, bundlePath, manifest.faces.regular),
    registerAsset(state, bundlePath, manifest.faces.bold),
    registerAsset(state, bundlePath, manifest.faces.italic),
    registerAsset(state, bundlePath, manifest.faces.boldItalic),
  ]);
  return Object.freeze({
    id,
    faces: Object.freeze({ regular, bold, italic, boldItalic }),
  });
}

async function publicBackgroundBundle(
  state: MutableRegistryState,
  id: string,
  bundlePath: string,
  manifest: BackgroundBundleManifest,
): Promise<PublicBackgroundBundle> {
  if (manifest.kind === "solid") {
    return Object.freeze({ id, type: "solid", color: manifest.color });
  }
  if (manifest.kind === "image") {
    return Object.freeze({
      id,
      type: "image",
      asset: await registerAsset(state, bundlePath, manifest.file),
    });
  }
  if (manifest.kind === "video") {
    const asset = await registerAsset(state, bundlePath, manifest.file);
    const poster =
      manifest.poster === undefined
        ? undefined
        : await registerAsset(state, bundlePath, manifest.poster);
    return Object.freeze({
      id,
      type: "video",
      asset,
      muted: true,
      ...(poster === undefined ? {} : { poster }),
    });
  }
  return Object.freeze({
    id,
    type: "procedural",
    preset: manifest.preset,
    backend: manifest.backend,
  });
}

function publicThemeBundle(
  id: string,
  manifest: ThemeBundleManifest,
): PublicThemeBundle {
  return Object.freeze({
    id,
    foreground: manifest.foreground,
    background: manifest.background,
    cursor: manifest.cursor,
    muted: manifest.muted,
    border: manifest.border,
    palette: Object.freeze([...manifest.palette]),
  });
}

interface DiscoveredBundles {
  readonly fonts: PublicFontBundle[];
  readonly backgrounds: PublicBackgroundBundle[];
  readonly themes: PublicThemeBundle[];
}

async function discoverCategory(
  state: MutableRegistryState,
  discovered: DiscoveredBundles,
  seen: Set<string>,
  rootPath: string,
  kind: AppearanceBundleKind,
): Promise<void> {
  const categoryPath = await canonicalDirectory(join(rootPath, CATEGORY_NAMES[kind]));
  if (categoryPath === undefined) return;
  for (const id of await directoryEntries(categoryPath)) {
    if (seen.has(id)) continue;
    try {
      validateAppearanceBundleId(id);
    } catch {
      continue;
    }
    const unresolvedBundle = join(categoryPath, id);
    const manifestPath = await canonicalManifest(
      unresolvedBundle,
      MANIFEST_NAMES[kind],
    );
    if (manifestPath === undefined) continue;
    const canonicalBundle = await canonicalDirectory(unresolvedBundle);
    if (canonicalBundle === undefined) continue;
    state.bundleCount += 1;
    if (state.bundleCount > MAX_APPEARANCE_BUNDLES) {
      throw new AppearanceAssetRegistryError(
        "bundle-limit",
        `registry exceeds ${MAX_APPEARANCE_BUNDLES} manifests`,
      );
    }
    let manifest;
    try {
      manifest = parseAppearanceBundleManifest(
        kind,
        await readManifest(manifestPath),
        manifestPath,
      );
    } catch (error) {
      if (error instanceof AppearanceAssetRegistryError) throw error;
      throw new AppearanceAssetRegistryError(
        "bundle-invalid",
        "bundle manifest failed validation",
        manifestPath,
        { cause: error },
      );
    }
    if (kind === "font") {
      discovered.fonts.push(
        await publicFontBundle(
          state,
          id,
          canonicalBundle,
          manifest as FontBundleManifest,
        ),
      );
    } else if (kind === "background") {
      discovered.backgrounds.push(
        await publicBackgroundBundle(
          state,
          id,
          canonicalBundle,
          manifest as BackgroundBundleManifest,
        ),
      );
    } else {
      discovered.themes.push(publicThemeBundle(id, manifest as ThemeBundleManifest));
    }
    // A bundle only shadows lower roots after its complete manifest and every
    // referenced asset have validated successfully.
    seen.add(id);
  }
}

/** Build a last-good candidate without exposing any filesystem path publicly. */
export async function buildAppearanceAssetRegistry(
  dataRoots: readonly string[],
): Promise<AppearanceAssetRegistry> {
  if (dataRoots.length > MAX_APPEARANCE_DATA_ROOTS) {
    throw new AppearanceAssetRegistryError(
      "bundle-limit",
      `registry has more than ${MAX_APPEARANCE_DATA_ROOTS} data roots`,
    );
  }
  const state: MutableRegistryState = {
    assets: new Map(),
    assetCache: new Map(),
    revision: { value: "0".repeat(64) },
    bundleCount: 0,
    totalAssetBytes: 0,
  };
  const discovered: DiscoveredBundles = {
    fonts: [],
    backgrounds: [],
    themes: [],
  };
  const seen = new Map<AppearanceBundleKind, Set<string>>(
    KINDS.map((kind) => [kind, new Set<string>()]),
  );
  for (const unresolvedRoot of dataRoots) {
    if (!isAbsolute(unresolvedRoot)) {
      throw new AppearanceAssetRegistryError(
        "discovery-failed",
        "data root must be absolute",
        unresolvedRoot,
      );
    }
    const rootPath = await canonicalDirectory(unresolvedRoot);
    if (rootPath === undefined) continue;
    for (const kind of KINDS) {
      await discoverCategory(
        state,
        discovered,
        seen.get(kind)!,
        rootPath,
        kind,
      );
    }
  }
  const snapshot: PublicAppearanceAssetRegistry = Object.freeze({
    version: APPEARANCE_BUNDLE_VERSION,
    get revision() {
      return state.revision.value;
    },
    fonts: Object.freeze(discovered.fonts.toSorted((a, b) => a.id.localeCompare(b.id))),
    backgrounds: Object.freeze(
      discovered.backgrounds.toSorted((a, b) => a.id.localeCompare(b.id)),
    ),
    themes: Object.freeze(discovered.themes.toSorted((a, b) => a.id.localeCompare(b.id))),
  });
  const revisionMaterial = JSON.stringify(snapshot, (key, value) =>
    key === "revision" || key === "url" ? undefined : value,
  );
  state.revision.value = createHash("sha256")
    .update(revisionMaterial, "utf8")
    .digest("hex");
  Object.freeze(state.revision);
  return new AppearanceAssetRegistry(snapshot, state.assets);
}

export { AppearanceBundleSchemaError };
