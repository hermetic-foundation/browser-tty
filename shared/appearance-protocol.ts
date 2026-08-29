export const APPEARANCE_PROTOCOL_VERSION = 1 as const;
export const LEGACY_APPEARANCE_CATALOG_PROTOCOL_VERSION = 1 as const;
export const APPEARANCE_CATALOG_PROTOCOL_VERSION = 2 as const;
export const MAX_PUBLIC_APPEARANCE_PROFILES = 32;
export const MAX_PUBLIC_APPEARANCE_PROFILE_LABEL_BYTES = 128;
export const MAX_PUBLIC_APPEARANCE_PROGRAM_CODE_BYTES = 128 * 1024;
export const MAX_PUBLIC_APPEARANCE_CATALOG_BYTES = 512 * 1024;

export type AppearanceFontWeight = 400 | 700;
export type AppearanceFontStyle = "normal" | "italic";

export interface PublicFontFace {
  readonly weight: AppearanceFontWeight;
  readonly style: AppearanceFontStyle;
  readonly url: string;
}

export interface PublicFont {
  readonly preset: string;
  readonly family: string;
  readonly size: number;
  readonly lineHeight: number;
  readonly features: readonly string[];
  readonly faces: readonly PublicFontFace[];
}

export interface PublicTheme {
  readonly preset: string;
  readonly foreground: string;
  readonly background: string;
  readonly cursor: string;
  readonly muted: string;
  readonly border: string;
  readonly palette: readonly string[];
}

interface PublicBackgroundBase {
  readonly preset: string;
  readonly shade: number;
}

export interface PublicSolidBackground extends PublicBackgroundBase {
  readonly kind: "solid";
  readonly color: string;
}

export type BackgroundFit = "contain" | "cover";
export type BackgroundPosition =
  | "bottom"
  | "bottom-left"
  | "bottom-right"
  | "center"
  | "left"
  | "right"
  | "top"
  | "top-left"
  | "top-right";

export interface PublicImageBackground extends PublicBackgroundBase {
  readonly kind: "image";
  readonly url: string;
  readonly fit: BackgroundFit;
  readonly position: BackgroundPosition;
}

export interface PublicVideoBackground extends PublicBackgroundBase {
  readonly kind: "video";
  readonly url: string;
  readonly posterUrl?: string;
  readonly fit: BackgroundFit;
  readonly position: BackgroundPosition;
  readonly muted: true;
}

export type PublicBackground =
  | PublicSolidBackground
  | PublicImageBackground
  | PublicVideoBackground;

export type AppearanceProgramBackend = "canvas2d" | "webgl2" | "webgpu";

export interface PublicProgramBackground extends PublicBackgroundBase {
  readonly kind: "program";
  /** Profile ID used as a stable logical identity for profile-local code. */
  readonly preset: string;
  readonly backend: AppearanceProgramBackend;
  readonly code: string;
  readonly fps: number;
  readonly renderScale: number;
}

export type PublicProfileBackground =
  | PublicSolidBackground
  | PublicImageBackground
  | PublicVideoBackground
  | PublicProgramBackground;

export interface PublicAppearanceProfile {
  readonly id: string;
  readonly label: string;
  readonly theme: PublicTheme;
  readonly background: PublicProfileBackground;
}

export interface LegacyPublicAppearanceProfile {
  readonly id: string;
  readonly label: string;
  readonly theme: PublicTheme;
  readonly background: PublicBackground;
}

export interface LegacyPublicAppearanceCatalog {
  readonly version: typeof LEGACY_APPEARANCE_CATALOG_PROTOCOL_VERSION;
  readonly revision: string;
  readonly defaultProfile: string;
  readonly font: PublicFont;
  readonly profiles: readonly LegacyPublicAppearanceProfile[];
}

export interface PublicAppearanceCatalog {
  readonly version: typeof APPEARANCE_CATALOG_PROTOCOL_VERSION;
  readonly revision: string;
  readonly defaultProfile: string;
  readonly font: PublicFont;
  readonly profiles: readonly PublicAppearanceProfile[];
}

export interface PublicAppearanceSnapshot {
  readonly version: typeof APPEARANCE_PROTOCOL_VERSION;
  readonly revision: string;
  readonly font: PublicFont;
  readonly theme: PublicTheme;
  readonly background: PublicBackground;
}

export class AppearanceProtocolError extends Error {
  override readonly name = "AppearanceProtocolError";

  public constructor(
    message: string,
    readonly keyPath: string,
  ) {
    super(`${keyPath}: ${message}`);
  }
}

type UnknownRecord = Record<string, unknown>;

const REVISION = /^[a-f0-9]{64}$/;
const PRESET_ID = /^[a-z0-9](?:[a-z0-9._-]{0,63})$/;
const INTERNAL_FAMILY = /^BrowserTTY-[A-Za-z0-9_-]{1,96}$/;
const FEATURE_TAG = /^[A-Za-z0-9 ]{4}$/;
const COLOR = /^#[0-9A-Fa-f]{6}$/;
const ASSET_ID = /^[a-f0-9]{32,64}$/;
const MAX_FEATURES = 32;
const POSITIONS = new Set<BackgroundPosition>([
  "bottom",
  "bottom-left",
  "bottom-right",
  "center",
  "left",
  "right",
  "top",
  "top-left",
  "top-right",
]);
const UNSAFE_PROFILE_LABEL =
  /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const encoder = new TextEncoder();

function table(value: unknown, path: string): UnknownRecord {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    throw new AppearanceProtocolError("must be an object", path);
  }
  return value as UnknownRecord;
}

function knownKeys(
  value: UnknownRecord,
  allowed: readonly string[],
  path: string,
): void {
  const allowedKeys = new Set(allowed);
  const unknown = Object.keys(value).filter((key) => !allowedKeys.has(key));
  if (unknown.length > 0) {
    unknown.sort();
    throw new AppearanceProtocolError(
      `contains unknown ${unknown.length === 1 ? "key" : "keys"}: ${unknown.join(", ")}`,
      path,
    );
  }
}

function stringMatching(
  value: unknown,
  expression: RegExp,
  path: string,
  description: string,
): string {
  if (typeof value !== "string" || !expression.test(value)) {
    throw new AppearanceProtocolError(`must be ${description}`, path);
  }
  return value;
}

function numberInRange(
  value: unknown,
  minimum: number,
  maximum: number,
  path: string,
  integer = false,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum ||
    (integer && !Number.isInteger(value))
  ) {
    throw new AppearanceProtocolError(
      `must be ${integer ? "an integer" : "a finite number"} between ${minimum} and ${maximum}`,
      path,
    );
  }
  return value;
}

function color(value: unknown, path: string): string {
  return stringMatching(value, COLOR, path, "a #RRGGBB color").toLowerCase();
}

function preset(value: unknown, path: string): string {
  return stringMatching(
    value,
    PRESET_ID,
    path,
    "a safe lowercase preset ID",
  );
}

function assetUrl(
  value: unknown,
  revision: string,
  baseUrl: string,
  path: string,
): string {
  if (typeof value !== "string" || value.includes("?") || value.includes("#")) {
    throw new AppearanceProtocolError("must be a registered asset URL", path);
  }
  const prefix = `/api/v1/appearance/assets/${revision}/`;
  if (!value.startsWith(prefix)) {
    throw new AppearanceProtocolError("must be a registered asset URL", path);
  }
  const identifier = value.slice(prefix.length);
  if (!ASSET_ID.test(identifier)) {
    throw new AppearanceProtocolError("contains an invalid asset ID", path);
  }
  let base: URL;
  let parsed: URL;
  try {
    base = new URL(baseUrl);
    parsed = new URL(value, base);
  } catch (error) {
    throw new AppearanceProtocolError(
      `is not a valid URL${error instanceof Error ? `: ${error.message}` : ""}`,
      path,
    );
  }
  if (
    parsed.origin !== base.origin ||
    parsed.pathname !== value ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new AppearanceProtocolError("must stay on the application origin", path);
  }
  return value;
}

function fontFace(
  input: unknown,
  revision: string,
  baseUrl: string,
  index: number,
  fontPath: string,
): PublicFontFace {
  const path = `${fontPath}.faces[${index}]`;
  const face = table(input, path);
  knownKeys(face, ["weight", "style", "url"], path);
  if (face.weight !== 400 && face.weight !== 700) {
    throw new AppearanceProtocolError("must be 400 or 700", `${path}.weight`);
  }
  if (face.style !== "normal" && face.style !== "italic") {
    throw new AppearanceProtocolError(
      "must be normal or italic",
      `${path}.style`,
    );
  }
  return Object.freeze({
    weight: face.weight,
    style: face.style,
    url: assetUrl(face.url, revision, baseUrl, `${path}.url`),
  });
}

function font(
  input: unknown,
  revision: string,
  baseUrl: string,
  path = "appearance.font",
): PublicFont {
  const value = table(input, path);
  knownKeys(
    value,
    ["preset", "family", "size", "lineHeight", "features", "faces"],
    path,
  );
  if (!Array.isArray(value.features) || value.features.length > MAX_FEATURES) {
    throw new AppearanceProtocolError(
      `must contain at most ${MAX_FEATURES} feature tags`,
      `${path}.features`,
    );
  }
  const features = value.features.map((feature, index) =>
    stringMatching(
      feature,
      FEATURE_TAG,
      `${path}.features[${index}]`,
      "a four-character OpenType feature tag",
    ),
  );
  if (new Set(features).size !== features.length) {
    throw new AppearanceProtocolError(
      "must not contain duplicate tags",
      `${path}.features`,
    );
  }
  if (!Array.isArray(value.faces) || value.faces.length !== 4) {
    throw new AppearanceProtocolError(
      "must contain exactly four faces",
      `${path}.faces`,
    );
  }
  const faces = value.faces.map((faceValue, index) =>
    fontFace(faceValue, revision, baseUrl, index, path),
  );
  const faceKeys = faces.map((faceValue) =>
    `${faceValue.weight}:${faceValue.style}`,
  );
  if (
    new Set(faceKeys).size !== 4 ||
    !["400:normal", "700:normal", "400:italic", "700:italic"].every(
      (key) => faceKeys.includes(key),
    )
  ) {
    throw new AppearanceProtocolError(
      "must contain normal and italic faces at weights 400 and 700",
      `${path}.faces`,
    );
  }
  return Object.freeze({
    preset: preset(value.preset, `${path}.preset`),
    family: stringMatching(
      value.family,
      INTERNAL_FAMILY,
      `${path}.family`,
      "a generated internal font family",
    ),
    size: numberInRange(value.size, 6, 96, `${path}.size`),
    lineHeight: numberInRange(
      value.lineHeight,
      1,
      3,
      `${path}.lineHeight`,
    ),
    features: Object.freeze(features),
    faces: Object.freeze(faces),
  });
}

function theme(input: unknown, path = "appearance.theme"): PublicTheme {
  const value = table(input, path);
  knownKeys(
    value,
    ["preset", "foreground", "background", "cursor", "muted", "border", "palette"],
    path,
  );
  if (!Array.isArray(value.palette) || value.palette.length !== 16) {
    throw new AppearanceProtocolError(
      "must contain exactly 16 colors",
      `${path}.palette`,
    );
  }
  return Object.freeze({
    preset: preset(value.preset, `${path}.preset`),
    foreground: color(value.foreground, `${path}.foreground`),
    background: color(value.background, `${path}.background`),
    cursor: color(value.cursor, `${path}.cursor`),
    muted: color(value.muted, `${path}.muted`),
    border: color(value.border, `${path}.border`),
    palette: Object.freeze(
      value.palette.map((entry, index) =>
        color(entry, `${path}.palette[${index}]`),
      ),
    ),
  });
}

function fit(value: unknown, path: string): BackgroundFit {
  if (value !== "contain" && value !== "cover") {
    throw new AppearanceProtocolError("must be contain or cover", path);
  }
  return value;
}

function position(value: unknown, path: string): BackgroundPosition {
  if (typeof value !== "string" || !POSITIONS.has(value as BackgroundPosition)) {
    throw new AppearanceProtocolError("is not a supported position", path);
  }
  return value as BackgroundPosition;
}

function background(
  input: unknown,
  revision: string,
  baseUrl: string,
  path = "appearance.background",
): PublicBackground {
  const value = table(input, path);
  if (typeof value.kind !== "string") {
    throw new AppearanceProtocolError("must be a string", `${path}.kind`);
  }
  const common = {
    preset: preset(value.preset, `${path}.preset`),
    shade: numberInRange(value.shade, 0, 1, `${path}.shade`),
  };
  if (value.kind === "solid") {
    knownKeys(value, ["kind", "preset", "shade", "color"], path);
    return Object.freeze({
      kind: "solid",
      ...common,
      color: color(value.color, `${path}.color`),
    });
  }
  if (value.kind === "image") {
    knownKeys(
      value,
      ["kind", "preset", "shade", "url", "fit", "position"],
      path,
    );
    return Object.freeze({
      kind: "image",
      ...common,
      url: assetUrl(value.url, revision, baseUrl, `${path}.url`),
      fit: fit(value.fit, `${path}.fit`),
      position: position(value.position, `${path}.position`),
    });
  }
  if (value.kind === "video") {
    knownKeys(
      value,
      ["kind", "preset", "shade", "url", "posterUrl", "fit", "position", "muted"],
      path,
    );
    if (value.muted !== true) {
      throw new AppearanceProtocolError("must be true", `${path}.muted`);
    }
    const posterUrl =
      value.posterUrl === undefined
        ? undefined
        : assetUrl(value.posterUrl, revision, baseUrl, `${path}.posterUrl`);
    return Object.freeze({
      kind: "video",
      ...common,
      url: assetUrl(value.url, revision, baseUrl, `${path}.url`),
      ...(posterUrl === undefined ? {} : { posterUrl }),
      fit: fit(value.fit, `${path}.fit`),
      position: position(value.position, `${path}.position`),
      muted: true,
    });
  }
  throw new AppearanceProtocolError(
    "must be solid, image, or video",
    `${path}.kind`,
  );
}

function programBackend(
  value: unknown,
  path: string,
): AppearanceProgramBackend {
  if (value !== "canvas2d" && value !== "webgl2" && value !== "webgpu") {
    throw new AppearanceProtocolError(
      "must be canvas2d, webgl2, or webgpu",
      path,
    );
  }
  return value;
}

function programCode(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    encoder.encode(value).byteLength > MAX_PUBLIC_APPEARANCE_PROGRAM_CODE_BYTES
  ) {
    throw new AppearanceProtocolError(
      `must be a nonblank UTF-8 string of at most ${MAX_PUBLIC_APPEARANCE_PROGRAM_CODE_BYTES} bytes`,
      path,
    );
  }
  return value;
}

function profileBackground(
  input: unknown,
  revision: string,
  baseUrl: string,
  path: string,
  profileId: string,
): PublicProfileBackground {
  const value = table(input, path);
  if (value.kind !== "program") {
    return background(input, revision, baseUrl, path) as Exclude<
      PublicProfileBackground,
      PublicProgramBackground
    >;
  }
  knownKeys(
    value,
    [
      "kind",
      "preset",
      "backend",
      "code",
      "shade",
      "fps",
      "renderScale",
    ],
    path,
  );
  const programPreset = preset(value.preset, `${path}.preset`);
  if (programPreset !== profileId) {
    throw new AppearanceProtocolError(
      `must match the containing profile ID ${profileId}`,
      `${path}.preset`,
    );
  }
  return Object.freeze({
    kind: "program",
    preset: programPreset,
    backend: programBackend(value.backend, `${path}.backend`),
    code: programCode(value.code, `${path}.code`),
    shade: numberInRange(value.shade, 0, 1, `${path}.shade`),
    fps: numberInRange(value.fps, 1, 60, `${path}.fps`, true),
    renderScale: numberInRange(
      value.renderScale,
      0.25,
      1,
      `${path}.renderScale`,
    ),
  });
}

function profileLabel(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    encoder.encode(value).byteLength >
      MAX_PUBLIC_APPEARANCE_PROFILE_LABEL_BYTES ||
    UNSAFE_PROFILE_LABEL.test(value)
  ) {
    throw new AppearanceProtocolError(
      `must be a safe nonempty label of at most ${MAX_PUBLIC_APPEARANCE_PROFILE_LABEL_BYTES} UTF-8 bytes`,
      path,
    );
  }
  return value;
}

/** Validate and deep-copy the complete browser-visible profile catalog. */
export function parsePublicAppearanceCatalog(
  input: unknown,
  baseUrl: string,
): PublicAppearanceCatalog {
  const root = table(input, "catalog");
  knownKeys(
    root,
    ["version", "revision", "defaultProfile", "font", "profiles"],
    "catalog",
  );
  if (root.version !== APPEARANCE_CATALOG_PROTOCOL_VERSION) {
    throw new AppearanceProtocolError(
      `must equal ${APPEARANCE_CATALOG_PROTOCOL_VERSION}`,
      "catalog.version",
    );
  }
  const revision = stringMatching(
    root.revision,
    REVISION,
    "catalog.revision",
    "a 64-character lowercase hexadecimal revision",
  );
  if (
    !Array.isArray(root.profiles) ||
    root.profiles.length === 0 ||
    root.profiles.length > MAX_PUBLIC_APPEARANCE_PROFILES
  ) {
    throw new AppearanceProtocolError(
      `must contain between 1 and ${MAX_PUBLIC_APPEARANCE_PROFILES} profiles`,
      "catalog.profiles",
    );
  }
  const profiles = root.profiles.map((inputProfile, index) => {
    const path = `catalog.profiles[${index}]`;
    const value = table(inputProfile, path);
    knownKeys(value, ["id", "label", "theme", "background"], path);
    const id = preset(value.id, `${path}.id`);
    return Object.freeze({
      id,
      label: profileLabel(value.label, `${path}.label`),
      theme: theme(value.theme, `${path}.theme`),
      background: profileBackground(
        value.background,
        revision,
        baseUrl,
        `${path}.background`,
        id,
      ),
    });
  });
  const ids = profiles.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) {
    throw new AppearanceProtocolError(
      "must not contain duplicate profile IDs",
      "catalog.profiles",
    );
  }
  const defaultProfile = preset(
    root.defaultProfile,
    "catalog.defaultProfile",
  );
  if (!ids.includes(defaultProfile)) {
    throw new AppearanceProtocolError(
      "must name a profile in the catalog",
      "catalog.defaultProfile",
    );
  }
  const catalog = Object.freeze({
    version: APPEARANCE_CATALOG_PROTOCOL_VERSION,
    revision,
    defaultProfile,
    font: font(root.font, revision, baseUrl, "catalog.font"),
    profiles: Object.freeze(profiles),
  });
  const serializedBytes = encoder.encode(JSON.stringify(catalog)).byteLength;
  if (serializedBytes > MAX_PUBLIC_APPEARANCE_CATALOG_BYTES) {
    throw new AppearanceProtocolError(
      `serialized normalized catalog must contain at most ${MAX_PUBLIC_APPEARANCE_CATALOG_BYTES} UTF-8 bytes`,
      "catalog",
    );
  }
  return catalog;
}

/** Validate the static-only catalog retained for already-loaded v1 clients. */
export function parseLegacyPublicAppearanceCatalog(
  input: unknown,
  baseUrl: string,
): LegacyPublicAppearanceCatalog {
  const root = table(input, "catalog");
  knownKeys(
    root,
    ["version", "revision", "defaultProfile", "font", "profiles"],
    "catalog",
  );
  if (root.version !== LEGACY_APPEARANCE_CATALOG_PROTOCOL_VERSION) {
    throw new AppearanceProtocolError(
      `must equal ${LEGACY_APPEARANCE_CATALOG_PROTOCOL_VERSION}`,
      "catalog.version",
    );
  }
  const revision = stringMatching(
    root.revision,
    REVISION,
    "catalog.revision",
    "a 64-character lowercase hexadecimal revision",
  );
  if (
    !Array.isArray(root.profiles) ||
    root.profiles.length === 0 ||
    root.profiles.length > MAX_PUBLIC_APPEARANCE_PROFILES
  ) {
    throw new AppearanceProtocolError(
      `must contain between 1 and ${MAX_PUBLIC_APPEARANCE_PROFILES} profiles`,
      "catalog.profiles",
    );
  }
  const profiles = root.profiles.map((inputProfile, index) => {
    const path = `catalog.profiles[${index}]`;
    const value = table(inputProfile, path);
    knownKeys(value, ["id", "label", "theme", "background"], path);
    return Object.freeze({
      id: preset(value.id, `${path}.id`),
      label: profileLabel(value.label, `${path}.label`),
      theme: theme(value.theme, `${path}.theme`),
      background: background(
        value.background,
        revision,
        baseUrl,
        `${path}.background`,
      ),
    });
  });
  const ids = profiles.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) {
    throw new AppearanceProtocolError(
      "must not contain duplicate profile IDs",
      "catalog.profiles",
    );
  }
  const defaultProfile = preset(
    root.defaultProfile,
    "catalog.defaultProfile",
  );
  if (!ids.includes(defaultProfile)) {
    throw new AppearanceProtocolError(
      "must name a profile in the catalog",
      "catalog.defaultProfile",
    );
  }
  return Object.freeze({
    version: LEGACY_APPEARANCE_CATALOG_PROTOCOL_VERSION,
    revision,
    defaultProfile,
    font: font(root.font, revision, baseUrl, "catalog.font"),
    profiles: Object.freeze(profiles),
  });
}

/** Project v2 program profiles into static theme-colored v1 profiles. */
export function projectLegacyPublicAppearanceCatalog(
  catalog: PublicAppearanceCatalog,
  baseUrl: string,
): LegacyPublicAppearanceCatalog {
  return parseLegacyPublicAppearanceCatalog(
    {
      version: LEGACY_APPEARANCE_CATALOG_PROTOCOL_VERSION,
      revision: catalog.revision,
      defaultProfile: catalog.defaultProfile,
      font: catalog.font,
      profiles: catalog.profiles.map((profile) => ({
        id: profile.id,
        label: profile.label,
        theme: profile.theme,
        background:
          profile.background.kind === "program"
            ? {
                kind: "solid",
                preset: "solid",
                shade: profile.background.shade,
                color: profile.theme.background,
              }
            : profile.background,
      })),
    },
    baseUrl,
  );
}

/** Validate and copy the only appearance data that may cross into the browser. */
export function parsePublicAppearanceSnapshot(
  input: unknown,
  baseUrl: string,
): PublicAppearanceSnapshot {
  const root = table(input, "appearance");
  knownKeys(root, ["version", "revision", "font", "theme", "background"], "appearance");
  if (root.version !== APPEARANCE_PROTOCOL_VERSION) {
    throw new AppearanceProtocolError(
      `must equal ${APPEARANCE_PROTOCOL_VERSION}`,
      "appearance.version",
    );
  }
  const revision = stringMatching(
    root.revision,
    REVISION,
    "appearance.revision",
    "a 64-character lowercase hexadecimal revision",
  );
  return Object.freeze({
    version: APPEARANCE_PROTOCOL_VERSION,
    revision,
    font: font(root.font, revision, baseUrl),
    theme: theme(root.theme),
    background: background(root.background, revision, baseUrl),
  });
}
