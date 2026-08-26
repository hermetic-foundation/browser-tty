import { parse, TomlError } from "smol-toml";

export const APPEARANCE_BUNDLE_VERSION = 1 as const;
export const PROCEDURAL_BACKGROUND_BUNDLE_VERSION = 2 as const;
export const MAX_APPEARANCE_BUNDLE_ID_LENGTH = 64;
export const MAX_APPEARANCE_ASSET_REFERENCE_LENGTH = 256;

const BUNDLE_ID = /^[a-z0-9](?:[a-z0-9._-]{0,63})$/u;
const REFERENCE_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const RGB_COLOR = /^#[0-9a-fA-F]{6}$/u;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif)$/u;
const VIDEO_EXTENSION = /\.(?:webm|mp4)$/u;
const MAX_TOML_DEPTH = 12;

export type FontFaceName = "regular" | "bold" | "italic" | "boldItalic";

export interface FontBundleManifest {
  readonly version: typeof APPEARANCE_BUNDLE_VERSION;
  readonly kind: "font";
  readonly faces: Readonly<Record<FontFaceName, string>>;
}

export interface SolidBackgroundManifest {
  readonly version: typeof APPEARANCE_BUNDLE_VERSION;
  readonly kind: "solid";
  readonly color: string;
}

export interface ImageBackgroundManifest {
  readonly version: typeof APPEARANCE_BUNDLE_VERSION;
  readonly kind: "image";
  readonly file: string;
}

export interface VideoBackgroundManifest {
  readonly version: typeof APPEARANCE_BUNDLE_VERSION;
  readonly kind: "video";
  readonly file: string;
  readonly poster?: string;
}

export interface ProceduralBackgroundManifest {
  readonly version:
    | typeof APPEARANCE_BUNDLE_VERSION
    | typeof PROCEDURAL_BACKGROUND_BUNDLE_VERSION;
  readonly kind: "procedural";
  readonly preset: "aurora";
  readonly backend: ProceduralBackgroundBackend;
}

export type ProceduralBackgroundBackend =
  | "auto"
  | "canvas2d"
  | "webgl2"
  | "webgpu";

export type BackgroundBundleManifest =
  | SolidBackgroundManifest
  | ImageBackgroundManifest
  | VideoBackgroundManifest
  | ProceduralBackgroundManifest;

export interface ThemeBundleManifest {
  readonly version: typeof APPEARANCE_BUNDLE_VERSION;
  readonly kind: "theme";
  readonly foreground: string;
  readonly background: string;
  readonly cursor: string;
  readonly muted: string;
  readonly border: string;
  readonly palette: readonly string[];
}

export type AppearanceBundleKind = "font" | "background" | "theme";
export type AppearanceBundleManifest =
  | FontBundleManifest
  | BackgroundBundleManifest
  | ThemeBundleManifest;

export class AppearanceBundleSchemaError extends Error {
  override readonly name = "AppearanceBundleSchemaError";

  public constructor(
    readonly detail: string,
    readonly keyPath: string,
    readonly manifestPath?: string,
  ) {
    super(
      `${manifestPath === undefined ? "" : `${manifestPath}: `}${keyPath}: ${detail}`,
    );
  }
}

type UnknownRecord = Record<string, unknown>;

function table(value: unknown, path: string): UnknownRecord {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    throw new AppearanceBundleSchemaError("must be a table", path);
  }
  return value as UnknownRecord;
}

function knownKeys(
  value: UnknownRecord,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value)
    .filter((key) => !allowedSet.has(key))
    .toSorted();
  if (unknown.length > 0) {
    throw new AppearanceBundleSchemaError(
      `contains unknown ${unknown.length === 1 ? "key" : "keys"}: ${unknown.join(", ")}`,
      path,
    );
  }
}

function exactVersion(root: UnknownRecord): void {
  if (root.version !== APPEARANCE_BUNDLE_VERSION) {
    throw new AppearanceBundleSchemaError(
      `must equal ${APPEARANCE_BUNDLE_VERSION}`,
      "bundle.version",
    );
  }
}

function requiredString(
  source: UnknownRecord,
  key: string,
  path: string,
): string {
  const value = source[key];
  if (typeof value !== "string") {
    throw new AppearanceBundleSchemaError("must be a string", `${path}.${key}`);
  }
  return value;
}

function rgb(value: unknown, path: string): string {
  if (typeof value !== "string" || !RGB_COLOR.test(value)) {
    throw new AppearanceBundleSchemaError(
      "must be an RGB color in #RRGGBB form",
      path,
    );
  }
  return value.toLowerCase();
}

export function validateAppearanceBundleId(id: string, path = "bundle.id"): string {
  if (!BUNDLE_ID.test(id)) {
    throw new AppearanceBundleSchemaError(
      `must be a lowercase logical ID of at most ${MAX_APPEARANCE_BUNDLE_ID_LENGTH} ASCII letters, digits, dots, underscores, or hyphens`,
      path,
    );
  }
  return id;
}

export function validateAppearanceAssetReference(
  value: unknown,
  path: string,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_APPEARANCE_ASSET_REFERENCE_LENGTH ||
    CONTROL_CHARACTER.test(value) ||
    value.startsWith("/") ||
    value.includes("\\")
  ) {
    throw new AppearanceBundleSchemaError(
      "must be a bounded relative asset reference without control characters",
      path,
    );
  }
  const components = value.split("/");
  if (
    components.some(
      (component) =>
        component === "." ||
        component === ".." ||
        !REFERENCE_COMPONENT.test(component),
    )
  ) {
    throw new AppearanceBundleSchemaError(
      "must contain only safe relative path components",
      path,
    );
  }
  return value;
}

function fileReference(
  value: unknown,
  path: string,
  extension: RegExp,
  formatDescription: string,
): string {
  const reference = validateAppearanceAssetReference(value, path);
  if (!extension.test(reference)) {
    throw new AppearanceBundleSchemaError(
      `must reference ${formatDescription}`,
      path,
    );
  }
  return reference;
}

export function validateFontBundleManifest(input: unknown): FontBundleManifest {
  const root = table(input, "bundle");
  knownKeys(root, ["version", "faces"], "bundle");
  exactVersion(root);
  const faces = table(root.faces, "bundle.faces");
  knownKeys(
    faces,
    ["regular", "bold", "italic", "bold_italic"],
    "bundle.faces",
  );
  const parsedFaces = Object.freeze({
    regular: fileReference(
      faces.regular,
      "bundle.faces.regular",
      /\.woff2$/u,
      "a .woff2 file",
    ),
    bold: fileReference(
      faces.bold,
      "bundle.faces.bold",
      /\.woff2$/u,
      "a .woff2 file",
    ),
    italic: fileReference(
      faces.italic,
      "bundle.faces.italic",
      /\.woff2$/u,
      "a .woff2 file",
    ),
    boldItalic: fileReference(
      faces.bold_italic,
      "bundle.faces.bold_italic",
      /\.woff2$/u,
      "a .woff2 file",
    ),
  });
  return Object.freeze({
    version: APPEARANCE_BUNDLE_VERSION,
    kind: "font",
    faces: parsedFaces,
  });
}

export function validateBackgroundBundleManifest(
  input: unknown,
): BackgroundBundleManifest {
  const root = table(input, "bundle");
  const type = requiredString(root, "type", "bundle");
  if (type === "solid") {
    exactVersion(root);
    knownKeys(root, ["version", "type", "color"], "bundle");
    return Object.freeze({
      version: APPEARANCE_BUNDLE_VERSION,
      kind: "solid",
      color: rgb(root.color, "bundle.color"),
    });
  }
  if (type === "image") {
    exactVersion(root);
    knownKeys(root, ["version", "type", "file"], "bundle");
    return Object.freeze({
      version: APPEARANCE_BUNDLE_VERSION,
      kind: "image",
      file: fileReference(
        root.file,
        "bundle.file",
        IMAGE_EXTENSION,
        "a PNG, JPEG, WebP, or GIF image",
      ),
    });
  }
  if (type === "video") {
    exactVersion(root);
    knownKeys(root, ["version", "type", "file", "poster"], "bundle");
    const file = fileReference(
      root.file,
      "bundle.file",
      VIDEO_EXTENSION,
      "a WebM or MP4 video",
    );
    const poster = Object.hasOwn(root, "poster")
      ? fileReference(
          root.poster,
          "bundle.poster",
          IMAGE_EXTENSION,
          "a PNG, JPEG, WebP, or GIF image",
        )
      : undefined;
    return Object.freeze({
      version: APPEARANCE_BUNDLE_VERSION,
      kind: "video",
      file,
      ...(poster === undefined ? {} : { poster }),
    });
  }
  if (type === "procedural") {
    if (
      root.version !== APPEARANCE_BUNDLE_VERSION &&
      root.version !== PROCEDURAL_BACKGROUND_BUNDLE_VERSION
    ) {
      throw new AppearanceBundleSchemaError(
        `must equal ${APPEARANCE_BUNDLE_VERSION} or ${PROCEDURAL_BACKGROUND_BUNDLE_VERSION} for a procedural background`,
        "bundle.version",
      );
    }
    knownKeys(
      root,
      root.version === APPEARANCE_BUNDLE_VERSION
        ? ["version", "type", "preset"]
        : ["version", "type", "preset", "backend"],
      "bundle",
    );
    if (root.preset !== "aurora") {
      throw new AppearanceBundleSchemaError(
        "must be the built-in preset aurora",
        "bundle.preset",
      );
    }
    const backend =
      root.version === APPEARANCE_BUNDLE_VERSION
        ? "auto"
        : root.backend;
    if (
      backend !== "auto" &&
      backend !== "canvas2d" &&
      backend !== "webgl2" &&
      backend !== "webgpu"
    ) {
      throw new AppearanceBundleSchemaError(
        "must be one of auto, canvas2d, webgl2, or webgpu",
        "bundle.backend",
      );
    }
    return Object.freeze({
      version: root.version,
      kind: "procedural",
      preset: "aurora",
      backend,
    });
  }
  throw new AppearanceBundleSchemaError(
    "must be one of solid, image, video, or procedural",
    "bundle.type",
  );
}

export function validateThemeBundleManifest(input: unknown): ThemeBundleManifest {
  const root = table(input, "bundle");
  knownKeys(
    root,
    [
      "version",
      "foreground",
      "background",
      "cursor",
      "muted",
      "border",
      "palette",
    ],
    "bundle",
  );
  exactVersion(root);
  if (!Array.isArray(root.palette) || root.palette.length !== 16) {
    throw new AppearanceBundleSchemaError(
      "must contain exactly 16 RGB colors",
      "bundle.palette",
    );
  }
  const palette = Object.freeze(
    root.palette.map((color, index) => rgb(color, `bundle.palette[${index}]`)),
  );
  return Object.freeze({
    version: APPEARANCE_BUNDLE_VERSION,
    kind: "theme",
    foreground: rgb(root.foreground, "bundle.foreground"),
    background: rgb(root.background, "bundle.background"),
    cursor: rgb(root.cursor, "bundle.cursor"),
    muted: rgb(root.muted, "bundle.muted"),
    border: rgb(root.border, "bundle.border"),
    palette,
  });
}

export function parseAppearanceBundleManifest(
  kind: AppearanceBundleKind,
  text: string,
  manifestPath = "<bundle manifest>",
): AppearanceBundleManifest {
  let input: unknown;
  try {
    input = parse(text, { maxDepth: MAX_TOML_DEPTH });
  } catch (error) {
    const detail = error instanceof TomlError ? error.message : "invalid TOML";
    throw new AppearanceBundleSchemaError(detail, "bundle", manifestPath);
  }
  try {
    if (kind === "font") return validateFontBundleManifest(input);
    if (kind === "background") return validateBackgroundBundleManifest(input);
    return validateThemeBundleManifest(input);
  } catch (error) {
    if (error instanceof AppearanceBundleSchemaError) {
      throw new AppearanceBundleSchemaError(
        error.detail,
        error.keyPath,
        manifestPath,
      );
    }
    throw error;
  }
}
