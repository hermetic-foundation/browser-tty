import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { TextDecoder } from "node:util";
import { parse, TomlError } from "smol-toml";
import {
  APPEARANCE_SETTING_PATHS,
  DEFAULT_APPEARANCE_SETTINGS,
  AppearanceSchemaError,
  assertValidAppearanceSettings,
  appearanceLayerSettingPaths,
  mergeAppearanceConfigLayer,
  validateAppearanceConfigLayer,
  type AppearanceConfigLayer,
  type AppearanceSettingPath,
  type AppearanceSettings,
} from "./schema.js";
import {
  resolveAppearancePaths,
  type AppearanceConfigCandidate,
  type AppearanceConfigOrigin,
  type AppearancePathOptions,
  type AppearancePathWarning,
  type ResolvedAppearancePaths,
} from "./xdg-paths.js";

export const MAX_APPEARANCE_CONFIG_BYTES = 256 * 1024;
const MAX_TOML_DEPTH = 16;

export type AppearanceConfigErrorCode =
  | "invalid-schema"
  | "invalid-toml"
  | "invalid-utf8"
  | "not-found"
  | "not-regular"
  | "read-failed"
  | "too-large";

export class AppearanceConfigError extends Error {
  override readonly name = "AppearanceConfigError";

  public constructor(
    readonly code: AppearanceConfigErrorCode,
    readonly configPath: string,
    message: string,
    options: {
      readonly cause?: unknown;
      readonly column?: number;
      readonly keyPath?: string;
      readonly line?: number;
    } = {},
  ) {
    const location =
      options.line === undefined
        ? configPath
        : `${configPath}:${options.line}${
            options.column === undefined ? "" : `:${options.column}`
          }`;
    super(`${location}: ${message}`, {
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
    if (options.column !== undefined) this.column = options.column;
    if (options.keyPath !== undefined) this.keyPath = options.keyPath;
    if (options.line !== undefined) this.line = options.line;
  }

  readonly column?: number;
  readonly keyPath?: string;
  readonly line?: number;
}

export interface AppearanceFileSource {
  readonly kind: "file";
  readonly origin: AppearanceConfigOrigin;
  readonly path: string;
}

export interface AppearanceDefaultSource {
  readonly kind: "default";
}

export type AppearanceValueSource =
  | AppearanceDefaultSource
  | AppearanceFileSource;

export interface AppearanceConfigProvenance {
  readonly layers: readonly AppearanceFileSource[];
  readonly values: Readonly<Record<AppearanceSettingPath, AppearanceValueSource>>;
}

export interface LoadedAppearanceConfig {
  readonly settings: AppearanceSettings;
  readonly provenance: AppearanceConfigProvenance;
  readonly dataRoots: readonly string[];
  readonly warnings: readonly AppearancePathWarning[];
}

const DEFAULT_SOURCE: AppearanceDefaultSource = Object.freeze({
  kind: "default",
});

async function readBoundedConfig(
  candidate: AppearanceConfigCandidate,
): Promise<string | undefined> {
  let handle;
  try {
    // Opening a FIFO for ordinary blocking reads waits indefinitely for a
    // writer before we can inspect it. Nonblocking mode is inert for regular
    // files and lets the subsequent fstat reject every non-regular entry.
    handle = await open(
      candidate.path,
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !candidate.required) return undefined;
    throw new AppearanceConfigError(
      code === "ENOENT" ? "not-found" : "read-failed",
      candidate.path,
      code === "ENOENT"
        ? "the explicitly configured file does not exist"
        : "could not open the configuration file",
      { cause: error },
    );
  }

  try {
    const status = await handle.stat();
    if (!status.isFile()) {
      throw new AppearanceConfigError(
        "not-regular",
        candidate.path,
        "configuration must be a regular file",
      );
    }
    if (status.size > MAX_APPEARANCE_CONFIG_BYTES) {
      throw new AppearanceConfigError(
        "too-large",
        candidate.path,
        `configuration exceeds the ${MAX_APPEARANCE_CONFIG_BYTES}-byte limit`,
      );
    }

    // Do not trust the earlier stat: a file can grow between stat and read.
    const bytes = Buffer.allocUnsafe(MAX_APPEARANCE_CONFIG_BYTES + 1);
    let length = 0;
    while (length < bytes.byteLength) {
      const result = await handle.read(
        bytes,
        length,
        bytes.byteLength - length,
        length,
      );
      if (result.bytesRead === 0) break;
      length += result.bytesRead;
    }
    if (length > MAX_APPEARANCE_CONFIG_BYTES) {
      throw new AppearanceConfigError(
        "too-large",
        candidate.path,
        `configuration exceeds the ${MAX_APPEARANCE_CONFIG_BYTES}-byte limit`,
      );
    }

    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, length),
      );
    } catch (error) {
      throw new AppearanceConfigError(
        "invalid-utf8",
        candidate.path,
        "configuration is not valid UTF-8",
        { cause: error },
      );
    }
  } catch (error) {
    if (error instanceof AppearanceConfigError) throw error;
    throw new AppearanceConfigError(
      "read-failed",
      candidate.path,
      "could not read the configuration file",
      { cause: error },
    );
  } finally {
    await handle.close();
  }
}

export function parseAppearanceConfigText(
  contents: string,
  configPath = "<configuration>",
): AppearanceConfigLayer {
  let document: unknown;
  try {
    document = parse(contents, { maxDepth: MAX_TOML_DEPTH });
  } catch (error) {
    if (error instanceof TomlError) {
      throw new AppearanceConfigError(
        "invalid-toml",
        configPath,
        error.message.replace(/^Invalid TOML document:\s*/u, "invalid TOML: "),
        {
          cause: error,
          column: error.column,
          line: error.line,
        },
      );
    }
    throw new AppearanceConfigError(
      "invalid-toml",
      configPath,
      "could not parse TOML",
      { cause: error },
    );
  }

  try {
    return validateAppearanceConfigLayer(document);
  } catch (error) {
    if (error instanceof AppearanceSchemaError) {
      throw new AppearanceConfigError(
        "invalid-schema",
        configPath,
        error.message,
        { cause: error, keyPath: error.keyPath },
      );
    }
    throw error;
  }
}

/** Load and merge all resolved files without consulting any other paths. */
export async function loadResolvedAppearanceConfig(
  paths: ResolvedAppearancePaths,
): Promise<LoadedAppearanceConfig> {
  let settings = DEFAULT_APPEARANCE_SETTINGS;
  const layers: AppearanceFileSource[] = [];
  let explicitProfilesSource: AppearanceFileSource | undefined;
  const values = Object.fromEntries(
    APPEARANCE_SETTING_PATHS.map((path) => [path, DEFAULT_SOURCE]),
  ) as Record<AppearanceSettingPath, AppearanceValueSource>;

  for (const candidate of paths.configCandidates) {
    const contents = await readBoundedConfig(candidate);
    if (contents === undefined) continue;
    const layer = parseAppearanceConfigText(contents, candidate.path);
    const source: AppearanceFileSource = Object.freeze({
      kind: "file",
      origin: candidate.origin,
      path: candidate.path,
    });
    try {
      settings = mergeAppearanceConfigLayer(settings, layer);
    } catch (error) {
      if (error instanceof AppearanceSchemaError) {
        throw new AppearanceConfigError(
          "invalid-schema",
          candidate.path,
          error.message,
          { cause: error, keyPath: error.keyPath },
        );
      }
      throw error;
    }
    layers.push(source);
    if (
      explicitProfilesSource === undefined &&
      layer.appearance?.profiles !== undefined
    ) {
      explicitProfilesSource = source;
    }
    for (const path of appearanceLayerSettingPaths(layer)) values[path] = source;
  }

  try {
    assertValidAppearanceSettings(settings);
  } catch (error) {
    if (!(error instanceof AppearanceSchemaError)) throw error;
    const defaultProfileSource = values["appearance.default_profile"];
    const source =
      defaultProfileSource?.kind === "file"
        ? defaultProfileSource
        : explicitProfilesSource ?? defaultProfileSource;
    throw new AppearanceConfigError(
      "invalid-schema",
      source?.kind === "file" ? source.path : "<compiled defaults>",
      error.message,
      { cause: error, keyPath: error.keyPath },
    );
  }

  const provenance: AppearanceConfigProvenance = Object.freeze({
    layers: Object.freeze(layers),
    values: Object.freeze(values),
  });
  return Object.freeze({
    settings,
    provenance,
    dataRoots: paths.dataRoots,
    warnings: paths.warnings,
  });
}

/** Resolve the XDG inputs and load their effective appearance configuration. */
export function loadAppearanceConfig(
  options: AppearancePathOptions = {},
): Promise<LoadedAppearanceConfig> {
  return loadResolvedAppearanceConfig(resolveAppearancePaths(options));
}
