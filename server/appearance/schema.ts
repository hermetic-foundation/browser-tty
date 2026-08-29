import {
  MAX_PUBLIC_APPEARANCE_PROFILE_LABEL_BYTES,
  MAX_PUBLIC_APPEARANCE_PROFILES,
  MAX_PUBLIC_APPEARANCE_PROGRAM_CODE_BYTES,
} from "../../shared/appearance-protocol.js";

export const LEGACY_APPEARANCE_CONFIG_VERSION = 1 as const;
export const PROFILE_APPEARANCE_CONFIG_VERSION = 2 as const;
export const APPEARANCE_CONFIG_VERSION = 3 as const;
export const MAX_APPEARANCE_PROFILES = MAX_PUBLIC_APPEARANCE_PROFILES;
export const MAX_APPEARANCE_PROFILE_LABEL_BYTES =
  MAX_PUBLIC_APPEARANCE_PROFILE_LABEL_BYTES;
export const MAX_APPEARANCE_PROGRAM_CODE_BYTES =
  MAX_PUBLIC_APPEARANCE_PROGRAM_CODE_BYTES;

const PRESET_ID = /^[a-z0-9](?:[a-z0-9._-]{0,63})$/;
const FEATURE_TAG = /^[A-Za-z0-9 ]{4}$/;
const UNSAFE_LABEL_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const MAX_FONT_FEATURES = 32;
const textEncoder = new TextEncoder();

export interface TerminalFontSettings {
  readonly preset: string;
  readonly size: number;
  readonly lineHeight: number;
  readonly features: readonly string[];
}

export interface BackgroundSettings {
  readonly preset: string;
  readonly shade: number;
  readonly fps: number;
  readonly renderScale: number;
}

export type AppearanceProgramBackend = "canvas2d" | "webgl2" | "webgpu";

export interface AppearanceProgramSettings {
  readonly backend: AppearanceProgramBackend;
  readonly code: string;
}

export interface AppearanceProfileBackgroundSettings {
  readonly preset?: string;
  readonly program?: AppearanceProgramSettings;
  readonly shade?: number;
  readonly fps?: number;
  readonly renderScale?: number;
}

export interface AppearanceProfileSettings {
  readonly label?: string;
  readonly theme?: string;
  readonly background?: AppearanceProfileBackgroundSettings;
}

export interface AppearanceSettings {
  readonly version: typeof APPEARANCE_CONFIG_VERSION;
  readonly terminal: {
    readonly font: TerminalFontSettings;
  };
  readonly appearance: {
    /** Legacy-compatible base inherited by every named profile. */
    readonly theme: string;
    readonly background: BackgroundSettings;
    readonly defaultProfile: string;
    readonly profiles: Readonly<Record<string, AppearanceProfileSettings>>;
    /** Whether a version 2 or 3 layer has replaced the implicit catalog. */
    readonly profilesExplicit: boolean;
  };
}

interface BackgroundConfigLayer {
  readonly preset?: string;
  readonly shade?: number;
  readonly fps?: number;
  readonly renderScale?: number;
}

interface AppearanceProfileBackgroundConfigLayer extends BackgroundConfigLayer {
  readonly program?: AppearanceProgramSettings;
}

export interface AppearanceProfileConfigLayer {
  readonly label?: string;
  readonly theme?: string;
  readonly background?: AppearanceProfileBackgroundConfigLayer;
}

export interface AppearanceConfigLayer {
  readonly version:
    | typeof LEGACY_APPEARANCE_CONFIG_VERSION
    | typeof PROFILE_APPEARANCE_CONFIG_VERSION
    | typeof APPEARANCE_CONFIG_VERSION;
  readonly terminal?: {
    readonly font?: {
      readonly preset?: string;
      readonly size?: number;
      readonly lineHeight?: number;
      readonly features?: readonly string[];
    };
  };
  readonly appearance?: {
    readonly theme?: string;
    readonly background?: BackgroundConfigLayer;
    readonly defaultProfile?: string;
    readonly profiles?: Readonly<
      Record<string, AppearanceProfileConfigLayer>
    >;
  };
}

export type AppearanceSettingPath =
  | "terminal.font.preset"
  | "terminal.font.size"
  | "terminal.font.line_height"
  | "terminal.font.features"
  | "appearance.theme"
  | "appearance.background.preset"
  | "appearance.background.shade"
  | "appearance.background.fps"
  | "appearance.background.render_scale"
  | "appearance.default_profile"
  | `appearance.profiles.${string}.label`
  | `appearance.profiles.${string}.theme`
  | `appearance.profiles.${string}.background.preset`
  | `appearance.profiles.${string}.background.program.backend`
  | `appearance.profiles.${string}.background.program.code`
  | `appearance.profiles.${string}.background.shade`
  | `appearance.profiles.${string}.background.fps`
  | `appearance.profiles.${string}.background.render_scale`;

export const APPEARANCE_SETTING_PATHS: readonly AppearanceSettingPath[] =
  Object.freeze([
    "terminal.font.preset",
    "terminal.font.size",
    "terminal.font.line_height",
    "terminal.font.features",
    "appearance.theme",
    "appearance.background.preset",
    "appearance.background.shade",
    "appearance.background.fps",
    "appearance.background.render_scale",
    "appearance.default_profile",
  ]);

export class AppearanceSchemaError extends Error {
  override readonly name = "AppearanceSchemaError";

  public constructor(
    message: string,
    readonly keyPath: string,
  ) {
    super(`${keyPath}: ${message}`);
  }
}

type UnknownRecord = Record<string, unknown>;

function immutableProfile(
  profile: AppearanceProfileSettings,
): AppearanceProfileSettings {
  const background =
    profile.background === undefined
      ? undefined
      : Object.freeze({
          ...profile.background,
          ...(profile.background.program === undefined
            ? {}
            : { program: Object.freeze({ ...profile.background.program }) }),
        });
  return Object.freeze({
    ...(profile.label === undefined ? {} : { label: profile.label }),
    ...(profile.theme === undefined ? {} : { theme: profile.theme }),
    ...(background === undefined ? {} : { background }),
  });
}

function immutableSettings(settings: AppearanceSettings): AppearanceSettings {
  const features = Object.freeze([...settings.terminal.font.features]);
  const font = Object.freeze({ ...settings.terminal.font, features });
  const terminal = Object.freeze({ font });
  const background = Object.freeze({ ...settings.appearance.background });
  const profiles = Object.freeze(
    Object.fromEntries(
      Object.entries(settings.appearance.profiles)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([id, profile]) => [id, immutableProfile(profile)]),
    ),
  );
  const appearance = Object.freeze({
    theme: settings.appearance.theme,
    background,
    defaultProfile: settings.appearance.defaultProfile,
    profiles,
    profilesExplicit: settings.appearance.profilesExplicit,
  });
  return Object.freeze({
    version: APPEARANCE_CONFIG_VERSION,
    terminal,
    appearance,
  });
}

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings =
  immutableSettings({
    version: APPEARANCE_CONFIG_VERSION,
    terminal: {
      font: {
        preset: "jetbrains-mono-nerd",
        size: 14,
        lineHeight: 1.4,
        features: ["liga", "calt"],
      },
    },
    appearance: {
      theme: "default",
      background: {
        preset: "solid",
        shade: 0.55,
        fps: 30,
        renderScale: 0.75,
      },
      defaultProfile: "default",
      profiles: {
        default: { label: "Default" },
      },
      profilesExplicit: false,
    },
  });

function table(value: unknown, path: string): UnknownRecord {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    throw new AppearanceSchemaError("must be a table", path);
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
    throw new AppearanceSchemaError(
      `contains unknown ${unknown.length === 1 ? "key" : "keys"}: ${unknown.join(", ")}`,
      path,
    );
  }
}

function numberInRange(
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
  integer = false,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum ||
    (integer && !Number.isInteger(value))
  ) {
    throw new AppearanceSchemaError(
      `must be ${integer ? "an integer" : "a finite number"} between ${minimum} and ${maximum}`,
      path,
    );
  }
  return value;
}

function presetId(value: unknown, path: string): string {
  if (typeof value !== "string" || !PRESET_ID.test(value)) {
    throw new AppearanceSchemaError(
      "must be a lowercase preset ID of at most 64 ASCII letters, digits, dots, underscores, or hyphens",
      path,
    );
  }
  return value;
}

function profileLabel(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    textEncoder.encode(value).byteLength > MAX_APPEARANCE_PROFILE_LABEL_BYTES ||
    UNSAFE_LABEL_CHARACTERS.test(value)
  ) {
    throw new AppearanceSchemaError(
      `must be nonempty, contain at most ${MAX_APPEARANCE_PROFILE_LABEL_BYTES} UTF-8 bytes, and omit control or bidirectional override characters`,
      path,
    );
  }
  return value;
}

function programBackend(
  value: unknown,
  path: string,
): AppearanceProgramBackend {
  if (value !== "canvas2d" && value !== "webgl2" && value !== "webgpu") {
    throw new AppearanceSchemaError(
      "must be one of canvas2d, webgl2, or webgpu",
      path,
    );
  }
  return value;
}

function programCode(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    textEncoder.encode(value).byteLength > MAX_APPEARANCE_PROGRAM_CODE_BYTES
  ) {
    throw new AppearanceSchemaError(
      `must be a nonblank UTF-8 string of at most ${MAX_APPEARANCE_PROGRAM_CODE_BYTES} bytes`,
      path,
    );
  }
  return value;
}

function parseProgram(
  input: unknown,
  path: string,
): AppearanceProgramSettings {
  const program = table(input, path);
  knownKeys(program, ["backend", "code"], path);
  if (!Object.hasOwn(program, "backend")) {
    throw new AppearanceSchemaError("is required", `${path}.backend`);
  }
  if (!Object.hasOwn(program, "code")) {
    throw new AppearanceSchemaError("is required", `${path}.code`);
  }
  return Object.freeze({
    backend: programBackend(program.backend, `${path}.backend`),
    code: programCode(program.code, `${path}.code`),
  });
}

function fontFeatures(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value) || value.length > MAX_FONT_FEATURES) {
    throw new AppearanceSchemaError(
      `must be an array of at most ${MAX_FONT_FEATURES} OpenType feature tags`,
      path,
    );
  }
  const features = value.map((feature, index) => {
    if (typeof feature !== "string" || !FEATURE_TAG.test(feature)) {
      throw new AppearanceSchemaError(
        "must be a four-character ASCII OpenType feature tag",
        `${path}[${index}]`,
      );
    }
    return feature;
  });
  if (new Set(features).size !== features.length) {
    throw new AppearanceSchemaError("must not contain duplicate tags", path);
  }
  return Object.freeze(features);
}

function optional<T>(
  source: UnknownRecord,
  key: string,
  parse: (value: unknown, path: string) => T,
  path: string,
): T | undefined {
  return Object.hasOwn(source, key)
    ? parse(source[key], `${path}.${key}`)
    : undefined;
}

function parseBackground(
  input: unknown,
  path: string,
  allowProgram = false,
): AppearanceProfileBackgroundConfigLayer {
  const background = table(input, path);
  knownKeys(
    background,
    allowProgram
      ? ["preset", "program", "shade", "fps", "render_scale"]
      : ["preset", "shade", "fps", "render_scale"],
    path,
  );
  const preset = optional(background, "preset", presetId, path);
  const program =
    allowProgram && Object.hasOwn(background, "program")
      ? parseProgram(background.program, `${path}.program`)
      : undefined;
  if (preset !== undefined && program !== undefined) {
    throw new AppearanceSchemaError(
      "must select either preset or program, not both",
      path,
    );
  }
  const shade = optional(
    background,
    "shade",
    (value, keyPath) => numberInRange(value, keyPath, 0, 1),
    path,
  );
  const fps = optional(
    background,
    "fps",
    (value, keyPath) => numberInRange(value, keyPath, 1, 60, true),
    path,
  );
  const renderScale = optional(
    background,
    "render_scale",
    (value, keyPath) => numberInRange(value, keyPath, 0.25, 1),
    path,
  );
  return Object.freeze({
    ...(preset === undefined ? {} : { preset }),
    ...(program === undefined ? {} : { program }),
    ...(shade === undefined ? {} : { shade }),
    ...(fps === undefined ? {} : { fps }),
    ...(renderScale === undefined ? {} : { renderScale }),
  });
}

function parseProfiles(
  input: unknown,
  path: string,
  allowProgram: boolean,
): Readonly<Record<string, AppearanceProfileConfigLayer>> {
  const profiles = table(input, path);
  const entries = Object.entries(profiles);
  if (entries.length > MAX_APPEARANCE_PROFILES) {
    throw new AppearanceSchemaError(
      `must contain at most ${MAX_APPEARANCE_PROFILES} profiles`,
      path,
    );
  }
  const parsed: Record<string, AppearanceProfileConfigLayer> = {};
  for (const [unvalidatedId, inputProfile] of entries) {
    const id = presetId(unvalidatedId, `${path}.${unvalidatedId}`);
    const profilePath = `${path}.${id}`;
    const profile = table(inputProfile, profilePath);
    knownKeys(profile, ["label", "theme", "background"], profilePath);
    const label = optional(profile, "label", profileLabel, profilePath);
    const theme = optional(profile, "theme", presetId, profilePath);
    const background = Object.hasOwn(profile, "background")
      ? parseBackground(
          profile.background,
          `${profilePath}.background`,
          allowProgram,
        )
      : undefined;
    parsed[id] = Object.freeze({
      ...(label === undefined ? {} : { label }),
      ...(theme === undefined ? {} : { theme }),
      ...(background === undefined ? {} : { background }),
    });
  }
  return Object.freeze(parsed);
}

/** Validate one TOML layer. Version 1 remains strict and unchanged. */
export function validateAppearanceConfigLayer(
  input: unknown,
): AppearanceConfigLayer {
  const root = table(input, "config");
  knownKeys(root, ["version", "terminal", "appearance"], "config");
  if (
    root.version !== LEGACY_APPEARANCE_CONFIG_VERSION &&
    root.version !== PROFILE_APPEARANCE_CONFIG_VERSION &&
    root.version !== APPEARANCE_CONFIG_VERSION
  ) {
    throw new AppearanceSchemaError(
      `must equal supported schema version ${LEGACY_APPEARANCE_CONFIG_VERSION}, ${PROFILE_APPEARANCE_CONFIG_VERSION}, or ${APPEARANCE_CONFIG_VERSION}`,
      "config.version",
    );
  }
  const version = root.version;

  let terminalLayer: AppearanceConfigLayer["terminal"];
  if (Object.hasOwn(root, "terminal")) {
    const terminal = table(root.terminal, "config.terminal");
    knownKeys(terminal, ["font"], "config.terminal");
    let parsedFont: NonNullable<AppearanceConfigLayer["terminal"]>["font"];
    if (Object.hasOwn(terminal, "font")) {
      const font = table(terminal.font, "config.terminal.font");
      knownKeys(
        font,
        ["preset", "size", "line_height", "features"],
        "config.terminal.font",
      );
      const preset = optional(font, "preset", presetId, "config.terminal.font");
      const size = optional(
        font,
        "size",
        (value, path) => numberInRange(value, path, 6, 96),
        "config.terminal.font",
      );
      const lineHeight = optional(
        font,
        "line_height",
        (value, path) => numberInRange(value, path, 1, 3),
        "config.terminal.font",
      );
      const features = optional(
        font,
        "features",
        fontFeatures,
        "config.terminal.font",
      );
      parsedFont = Object.freeze({
        ...(preset === undefined ? {} : { preset }),
        ...(size === undefined ? {} : { size }),
        ...(lineHeight === undefined ? {} : { lineHeight }),
        ...(features === undefined ? {} : { features }),
      });
    }
    terminalLayer = Object.freeze({
      ...(parsedFont === undefined ? {} : { font: parsedFont }),
    });
  }

  let appearanceLayer: AppearanceConfigLayer["appearance"];
  if (Object.hasOwn(root, "appearance")) {
    const appearance = table(root.appearance, "config.appearance");
    knownKeys(
      appearance,
      version === LEGACY_APPEARANCE_CONFIG_VERSION
        ? ["theme", "background"]
        : ["theme", "background", "default_profile", "profiles"],
      "config.appearance",
    );
    const theme = optional(appearance, "theme", presetId, "config.appearance");
    const background = Object.hasOwn(appearance, "background")
      ? parseBackground(
          appearance.background,
          "config.appearance.background",
        )
      : undefined;
    const defaultProfile =
      version !== LEGACY_APPEARANCE_CONFIG_VERSION
        ? optional(
            appearance,
            "default_profile",
            presetId,
            "config.appearance",
          )
        : undefined;
    const profiles =
      version !== LEGACY_APPEARANCE_CONFIG_VERSION &&
      Object.hasOwn(appearance, "profiles")
        ? parseProfiles(
            appearance.profiles,
            "config.appearance.profiles",
            version === APPEARANCE_CONFIG_VERSION,
          )
        : undefined;
    appearanceLayer = Object.freeze({
      ...(theme === undefined ? {} : { theme }),
      ...(background === undefined ? {} : { background }),
      ...(defaultProfile === undefined ? {} : { defaultProfile }),
      ...(profiles === undefined ? {} : { profiles }),
    });
  }

  return Object.freeze({
    version,
    ...(terminalLayer === undefined ? {} : { terminal: terminalLayer }),
    ...(appearanceLayer === undefined ? {} : { appearance: appearanceLayer }),
  });
}

export function mergeAppearanceConfigLayer(
  current: AppearanceSettings,
  layer: AppearanceConfigLayer,
): AppearanceSettings {
  const incomingProfiles = layer.appearance?.profiles;
  const replacesImplicitProfiles =
    incomingProfiles !== undefined && !current.appearance.profilesExplicit;
  const profiles: Record<string, AppearanceProfileSettings> = {
    ...(replacesImplicitProfiles ? {} : current.appearance.profiles),
  };
  for (const [id, profile] of Object.entries(incomingProfiles ?? {})) {
    const previous = profiles[id] ?? {};
    let background: AppearanceProfileBackgroundSettings | undefined;
    if (previous.background !== undefined || profile.background !== undefined) {
      const incomingBackground = profile.background;
      background = { ...previous.background, ...incomingBackground };
      // A background source is an atomic choice. Higher-priority layers may
      // continue to override numeric presentation leaves independently, but a
      // complete incoming program or preset can never be combined with the
      // prior layer's other source kind.
      if (incomingBackground?.program !== undefined) {
        background = {
          program: incomingBackground.program,
          ...(background.shade === undefined ? {} : { shade: background.shade }),
          ...(background.fps === undefined ? {} : { fps: background.fps }),
          ...(background.renderScale === undefined
            ? {}
            : { renderScale: background.renderScale }),
        };
      } else if (incomingBackground?.preset !== undefined) {
        background = {
          preset: incomingBackground.preset,
          ...(background.shade === undefined ? {} : { shade: background.shade }),
          ...(background.fps === undefined ? {} : { fps: background.fps }),
          ...(background.renderScale === undefined
            ? {}
            : { renderScale: background.renderScale }),
        };
      }
    }
    profiles[id] = {
      ...(previous.label === undefined && profile.label === undefined
        ? {}
        : { label: profile.label ?? previous.label }),
      ...(previous.theme === undefined && profile.theme === undefined
        ? {}
        : { theme: profile.theme ?? previous.theme }),
      ...(background === undefined ? {} : { background }),
    };
  }
  if (Object.keys(profiles).length > MAX_APPEARANCE_PROFILES) {
    throw new AppearanceSchemaError(
      `merged configuration contains more than ${MAX_APPEARANCE_PROFILES} profiles`,
      "config.appearance.profiles",
    );
  }
  return immutableSettings({
    version: APPEARANCE_CONFIG_VERSION,
    terminal: {
      font: {
        ...current.terminal.font,
        ...layer.terminal?.font,
      },
    },
    appearance: {
      theme: layer.appearance?.theme ?? current.appearance.theme,
      background: {
        ...current.appearance.background,
        ...layer.appearance?.background,
      },
      defaultProfile:
        layer.appearance?.defaultProfile ??
        current.appearance.defaultProfile,
      profiles,
      profilesExplicit:
        current.appearance.profilesExplicit || incomingProfiles !== undefined,
    },
  });
}

export function assertValidAppearanceSettings(
  settings: AppearanceSettings,
): void {
  if (
    settings.appearance.profiles[settings.appearance.defaultProfile] ===
    undefined
  ) {
    throw new AppearanceSchemaError(
      `${settings.appearance.defaultProfile} must name one of the configured profiles: ${Object.keys(
        settings.appearance.profiles,
      ).join(", ")}`,
      "config.appearance.default_profile",
    );
  }
}

/** Return only leaf values explicitly supplied by a layer. */
export function appearanceLayerSettingPaths(
  layer: AppearanceConfigLayer,
): readonly AppearanceSettingPath[] {
  const paths: AppearanceSettingPath[] = [];
  const font = layer.terminal?.font;
  if (font?.preset !== undefined) paths.push("terminal.font.preset");
  if (font?.size !== undefined) paths.push("terminal.font.size");
  if (font?.lineHeight !== undefined) paths.push("terminal.font.line_height");
  if (font?.features !== undefined) paths.push("terminal.font.features");
  if (layer.appearance?.theme !== undefined) paths.push("appearance.theme");
  const background = layer.appearance?.background;
  if (background?.preset !== undefined) {
    paths.push("appearance.background.preset");
  }
  if (background?.shade !== undefined) {
    paths.push("appearance.background.shade");
  }
  if (background?.fps !== undefined) paths.push("appearance.background.fps");
  if (background?.renderScale !== undefined) {
    paths.push("appearance.background.render_scale");
  }
  if (layer.appearance?.defaultProfile !== undefined) {
    paths.push("appearance.default_profile");
  }
  for (const [id, profile] of Object.entries(
    layer.appearance?.profiles ?? {},
  )) {
    if (profile.label !== undefined) {
      paths.push(`appearance.profiles.${id}.label`);
    }
    if (profile.theme !== undefined) {
      paths.push(`appearance.profiles.${id}.theme`);
    }
    if (profile.background?.preset !== undefined) {
      paths.push(`appearance.profiles.${id}.background.preset`);
    }
    if (profile.background?.program !== undefined) {
      paths.push(`appearance.profiles.${id}.background.program.backend`);
      paths.push(`appearance.profiles.${id}.background.program.code`);
    }
    if (profile.background?.shade !== undefined) {
      paths.push(`appearance.profiles.${id}.background.shade`);
    }
    if (profile.background?.fps !== undefined) {
      paths.push(`appearance.profiles.${id}.background.fps`);
    }
    if (profile.background?.renderScale !== undefined) {
      paths.push(`appearance.profiles.${id}.background.render_scale`);
    }
  }
  return Object.freeze(paths);
}
