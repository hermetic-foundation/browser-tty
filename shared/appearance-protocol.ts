export const APPEARANCE_PROTOCOL_VERSION = 1 as const;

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

export interface PublicProceduralBackground extends PublicBackgroundBase {
  readonly kind: "procedural";
  readonly preset: "aurora";
  readonly seed: number;
  readonly fps: number;
  readonly renderScale: number;
}

export type PublicBackground =
  | PublicSolidBackground
  | PublicImageBackground
  | PublicVideoBackground
  | PublicProceduralBackground;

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
): PublicFontFace {
  const path = `appearance.font.faces[${index}]`;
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
): PublicFont {
  const path = "appearance.font";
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
    fontFace(faceValue, revision, baseUrl, index),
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

function theme(input: unknown): PublicTheme {
  const path = "appearance.theme";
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
): PublicBackground {
  const path = "appearance.background";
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
  if (value.kind === "procedural") {
    knownKeys(
      value,
      ["kind", "preset", "shade", "seed", "fps", "renderScale"],
      path,
    );
    if (common.preset !== "aurora") {
      throw new AppearanceProtocolError(
        "must be the built-in aurora preset",
        `${path}.preset`,
      );
    }
    return Object.freeze({
      kind: "procedural",
      preset: "aurora",
      shade: common.shade,
      seed: numberInRange(value.seed, 0, 0xffff_ffff, `${path}.seed`, true),
      fps: numberInRange(value.fps, 1, 60, `${path}.fps`, true),
      renderScale: numberInRange(
        value.renderScale,
        0.25,
        1,
        `${path}.renderScale`,
      ),
    });
  }
  throw new AppearanceProtocolError(
    "must be solid, image, video, or procedural",
    `${path}.kind`,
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

