import { isAbsolute, join } from "node:path";

const APPLICATION_DIRECTORY = "browser-tty";
const CONFIG_FILE = "config.toml";
const DEFAULT_CONFIG_DIRECTORIES = ["/etc/xdg"] as const;
const DEFAULT_DATA_DIRECTORIES = ["/usr/local/share", "/usr/share"] as const;
const MAX_DIRECTORY_ENTRIES = 64;
const PATH_CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

export type AppearanceConfigOrigin = "system" | "user" | "explicit";

export interface AppearanceConfigCandidate {
  readonly path: string;
  readonly origin: AppearanceConfigOrigin;
  readonly required: boolean;
}

export type AppearancePathWarningCode =
  | "empty-path-entry"
  | "missing-home"
  | "path-limit"
  | "relative-path";

export interface AppearancePathWarning {
  readonly code: AppearancePathWarningCode;
  readonly variable: string;
  readonly value?: string;
  readonly message: string;
}

export interface AppearancePathOptions {
  readonly environment?: NodeJS.ProcessEnv;
  /** A config file applied above the ordinary XDG layers. */
  readonly explicitConfigPath?: string;
  /** Data roots containing fonts/, backgrounds/, and themes/. */
  readonly explicitDataRoots?: readonly string[];
  /** Immutable packaged data roots, always at the lowest precedence. */
  readonly builtinDataRoots?: readonly string[];
  /** Stable system-profile roots, below user XDG data and above built-ins. */
  readonly systemDataRoots?: readonly string[];
  /** Ignore HOME and every XDG path, using only explicit and built-in inputs. */
  readonly isolated?: boolean;
}

export interface ResolvedAppearancePaths {
  /** Existing files are loaded in this order, from lowest to highest priority. */
  readonly configCandidates: readonly AppearanceConfigCandidate[];
  /** Asset roots are searched in this order, from highest to lowest priority. */
  readonly dataRoots: readonly string[];
  readonly isolated: boolean;
  readonly warnings: readonly AppearancePathWarning[];
}

export class AppearancePathError extends Error {
  override readonly name = "AppearancePathError";
}

function isSafeAbsolutePath(path: string): boolean {
  return isAbsolute(path) && !PATH_CONTROL_CHARACTER.test(path);
}

function assertAbsoluteOption(path: string, description: string): string {
  if (!isSafeAbsolutePath(path)) {
    throw new AppearancePathError(
      `${description} must be an absolute path without control characters.`,
    );
  }
  return path;
}

function warning(
  warnings: AppearancePathWarning[],
  code: AppearancePathWarningCode,
  variable: string,
  message: string,
  value?: string,
): void {
  warnings.push(Object.freeze({
    code,
    variable,
    ...(value === undefined ? {} : { value }),
    message,
  }));
}

function splitDirectoryVariable(
  environment: NodeJS.ProcessEnv,
  variable: "XDG_CONFIG_DIRS" | "XDG_DATA_DIRS",
  defaults: readonly string[],
  warnings: AppearancePathWarning[],
): string[] {
  const configured = environment[variable];
  if (configured === undefined || configured.length === 0) return [...defaults];

  const directories: string[] = [];
  const entries = configured.split(":");
  if (entries.length > MAX_DIRECTORY_ENTRIES) {
    warning(
      warnings,
      "path-limit",
      variable,
      `${variable} has more than ${MAX_DIRECTORY_ENTRIES} entries; additional entries were ignored.`,
    );
  }
  for (const entry of entries.slice(0, MAX_DIRECTORY_ENTRIES)) {
    if (entry.length === 0) {
      warning(
        warnings,
        "empty-path-entry",
        variable,
        `${variable} contains an empty path entry; it was ignored.`,
        entry,
      );
    } else if (!isSafeAbsolutePath(entry)) {
      warning(
        warnings,
        "relative-path",
        variable,
        `${variable} contains a non-absolute path; it was ignored.`,
        entry,
      );
    } else {
      directories.push(entry);
    }
  }
  return directories;
}

function userDirectory(
  environment: NodeJS.ProcessEnv,
  variable: "XDG_CONFIG_HOME" | "XDG_DATA_HOME",
  homeSuffix: readonly string[],
  warnings: AppearancePathWarning[],
): string | undefined {
  const configured = environment[variable];
  if (configured !== undefined && configured.length > 0) {
    if (isSafeAbsolutePath(configured)) return configured;
    warning(
      warnings,
      "relative-path",
      variable,
      `${variable} is not an absolute path; the HOME-based default will be used.`,
      configured,
    );
  }

  const home = environment.HOME;
  if (home !== undefined && isSafeAbsolutePath(home)) {
    return join(home, ...homeSuffix);
  }
  warning(
    warnings,
    "missing-home",
    "HOME",
    `${variable} is unavailable because HOME is missing or non-absolute.`,
    home,
  );
  return undefined;
}

function unique<T>(values: readonly T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const identity = key(value);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function uniqueLast<T>(values: readonly T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const value of values.toReversed()) {
    const identity = key(value);
    if (seen.has(identity)) continue;
    seen.add(identity);
    result.push(value);
  }
  return result.reverse();
}

/** Resolve config and asset roots without touching the filesystem. */
export function resolveAppearancePaths(
  options: AppearancePathOptions = {},
): ResolvedAppearancePaths {
  const environment = options.environment ?? process.env;
  const isolated = options.isolated === true;
  const warnings: AppearancePathWarning[] = [];
  const explicitConfigPath =
    options.explicitConfigPath === undefined
      ? undefined
      : assertAbsoluteOption(options.explicitConfigPath, "The explicit config path");
  const explicitDataRoots = (options.explicitDataRoots ?? []).map((path) =>
    assertAbsoluteOption(path, "An explicit data root"),
  );
  const builtinDataRoots = (options.builtinDataRoots ?? []).map((path) =>
    assertAbsoluteOption(path, "A built-in data root"),
  );
  const systemDataRoots = (options.systemDataRoots ?? []).map((path) =>
    assertAbsoluteOption(path, "A system data root"),
  );

  const configCandidates: AppearanceConfigCandidate[] = [];
  const xdgDataRoots: string[] = [];
  if (!isolated) {
    const systemConfigDirectories = splitDirectoryVariable(
      environment,
      "XDG_CONFIG_DIRS",
      DEFAULT_CONFIG_DIRECTORIES,
      warnings,
    );
    // XDG lists the most important directory first, whereas layers are loaded
    // from least to most important.
    for (const directory of systemConfigDirectories.toReversed()) {
      configCandidates.push({
        path: join(directory, APPLICATION_DIRECTORY, CONFIG_FILE),
        origin: "system",
        required: false,
      });
    }

    const userConfigDirectory = userDirectory(
      environment,
      "XDG_CONFIG_HOME",
      [".config"],
      warnings,
    );
    if (userConfigDirectory !== undefined) {
      configCandidates.push({
        path: join(userConfigDirectory, APPLICATION_DIRECTORY, CONFIG_FILE),
        origin: "user",
        required: false,
      });
    }

    const userDataDirectory = userDirectory(
      environment,
      "XDG_DATA_HOME",
      [".local", "share"],
      warnings,
    );
    if (userDataDirectory !== undefined) {
      xdgDataRoots.push(join(userDataDirectory, APPLICATION_DIRECTORY));
    }
    xdgDataRoots.push(
      ...splitDirectoryVariable(
        environment,
        "XDG_DATA_DIRS",
        DEFAULT_DATA_DIRECTORIES,
        warnings,
      ).map((directory) => join(directory, APPLICATION_DIRECTORY)),
    );
  }

  if (explicitConfigPath !== undefined) {
    configCandidates.push({
      path: explicitConfigPath,
      origin: "explicit",
      required: true,
    });
  }

  // An explicit path is deliberately highest precedence and required even if
  // it names the same path as an ordinary XDG candidate.
  const frozenCandidates = uniqueLast(
    configCandidates,
    (candidate) => candidate.path,
  ).map((candidate) => Object.freeze(candidate));
  const dataRoots = unique(
    [
      ...explicitDataRoots,
      ...xdgDataRoots,
      ...(isolated ? [] : systemDataRoots),
      ...builtinDataRoots,
    ],
    (path) => path,
  );

  return Object.freeze({
    configCandidates: Object.freeze(frozenCandidates),
    dataRoots: Object.freeze(dataRoots),
    isolated,
    warnings: Object.freeze(warnings),
  });
}
