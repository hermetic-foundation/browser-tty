export const APPEARANCE_CONFIG_VERSION = 1 as const;

const PRESET_ID = /^[a-z0-9](?:[a-z0-9._-]{0,63})$/;
const FEATURE_TAG = /^[A-Za-z0-9 ]{4}$/;
const MAX_FONT_FEATURES = 32;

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

export interface AppearanceSettings {
  readonly version: typeof APPEARANCE_CONFIG_VERSION;
  readonly terminal: {
    readonly font: TerminalFontSettings;
  };
  readonly appearance: {
    readonly theme: string;
    readonly background: BackgroundSettings;
  };
}

export interface AppearanceConfigLayer {
  readonly version: typeof APPEARANCE_CONFIG_VERSION;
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
    readonly background?: {
      readonly preset?: string;
      readonly shade?: number;
      readonly fps?: number;
      readonly renderScale?: number;
    };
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
  | "appearance.background.render_scale";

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

function immutableSettings(settings: AppearanceSettings): AppearanceSettings {
  const features = Object.freeze([...settings.terminal.font.features]);
  const font = Object.freeze({ ...settings.terminal.font, features });
  const terminal = Object.freeze({ font });
  const background = Object.freeze({ ...settings.appearance.background });
  const appearance = Object.freeze({
    ...settings.appearance,
    background,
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

/** Validate one TOML layer. Every present file has its own schema version. */
export function validateAppearanceConfigLayer(
  input: unknown,
): AppearanceConfigLayer {
  const root = table(input, "config");
  knownKeys(root, ["version", "terminal", "appearance"], "config");
  if (root.version !== APPEARANCE_CONFIG_VERSION) {
    throw new AppearanceSchemaError(
      `must equal the supported schema version ${APPEARANCE_CONFIG_VERSION}`,
      "config.version",
    );
  }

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
    knownKeys(appearance, ["theme", "background"], "config.appearance");
    const theme = optional(appearance, "theme", presetId, "config.appearance");
    let parsedBackground:
      | NonNullable<AppearanceConfigLayer["appearance"]>["background"]
      | undefined;
    if (Object.hasOwn(appearance, "background")) {
      const background = table(
        appearance.background,
        "config.appearance.background",
      );
      knownKeys(
        background,
        ["preset", "shade", "fps", "render_scale"],
        "config.appearance.background",
      );
      const preset = optional(
        background,
        "preset",
        presetId,
        "config.appearance.background",
      );
      const shade = optional(
        background,
        "shade",
        (value, path) => numberInRange(value, path, 0, 1),
        "config.appearance.background",
      );
      const fps = optional(
        background,
        "fps",
        (value, path) => numberInRange(value, path, 1, 60, true),
        "config.appearance.background",
      );
      const renderScale = optional(
        background,
        "render_scale",
        (value, path) => numberInRange(value, path, 0.25, 1),
        "config.appearance.background",
      );
      parsedBackground = Object.freeze({
        ...(preset === undefined ? {} : { preset }),
        ...(shade === undefined ? {} : { shade }),
        ...(fps === undefined ? {} : { fps }),
        ...(renderScale === undefined ? {} : { renderScale }),
      });
    }
    appearanceLayer = Object.freeze({
      ...(theme === undefined ? {} : { theme }),
      ...(parsedBackground === undefined
        ? {}
        : { background: parsedBackground }),
    });
  }

  return Object.freeze({
    version: APPEARANCE_CONFIG_VERSION,
    ...(terminalLayer === undefined ? {} : { terminal: terminalLayer }),
    ...(appearanceLayer === undefined ? {} : { appearance: appearanceLayer }),
  });
}

export function mergeAppearanceConfigLayer(
  current: AppearanceSettings,
  layer: AppearanceConfigLayer,
): AppearanceSettings {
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
    },
  });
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
  return Object.freeze(paths);
}
