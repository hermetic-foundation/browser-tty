import { stringify } from "smol-toml";
import { buildAppearanceAssetRegistry } from "./asset-registry.js";
import {
  loadResolvedAppearanceConfig,
  type LoadedAppearanceConfig,
} from "./config-loader.js";
import { resolveLoadedAppearance } from "./resolver.js";
import {
  AppearancePathError,
  resolveAppearancePaths,
  type AppearancePathOptions,
  type ResolvedAppearancePaths,
} from "./xdg-paths.js";

const USAGE = `Usage:
  browser-tty config check [--json] [discovery options]
  browser-tty config paths [--json] [discovery options]
  browser-tty config dump [--json] [discovery options]

Discovery options:
  --config FILE       apply an explicit configuration file at highest priority
  --data-dir DIR      add an asset data root at highest priority (repeatable)
  --isolated          ignore HOME and all XDG discovery
`;

export interface AppearanceCliIo {
  readonly stdout: { write(value: string): unknown };
  readonly stderr: { write(value: string): unknown };
}

interface ParsedAppearanceCli {
  readonly command: "check" | "dump" | "paths";
  readonly json: boolean;
  readonly help: boolean;
  readonly pathOptions: AppearancePathOptions;
}

export class AppearanceCliUsageError extends Error {
  override readonly name = "AppearanceCliUsageError";
}

function parseDataRootsEnvironment(value: string | undefined): string[] {
  if (value === undefined || value.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new AppearancePathError(
      "BROWSER_TTY_DATA_DIRS must be a JSON array of absolute paths.",
    );
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    throw new AppearancePathError(
      "BROWSER_TTY_DATA_DIRS must be a JSON array of absolute paths.",
    );
  }
  return parsed;
}

function environmentPathOptions(
  environment: NodeJS.ProcessEnv,
): AppearancePathOptions {
  const explicitConfigPath = environment.BROWSER_TTY_CONFIG;
  const explicitDataRoots = parseDataRootsEnvironment(
    environment.BROWSER_TTY_DATA_DIRS,
  );
  const systemDataRoot = environment.BROWSER_TTY_SYSTEM_DATA_ROOT;
  const builtinDataRoot = environment.BROWSER_TTY_BUILTIN_DATA_ROOT;
  return {
    environment,
    isolated: environment.BROWSER_TTY_CONFIG_ISOLATED === "1",
    ...(explicitConfigPath !== undefined && explicitConfigPath.length > 0
      ? { explicitConfigPath }
      : {}),
    ...(explicitDataRoots.length === 0
      ? {}
      : { explicitDataRoots: Object.freeze(explicitDataRoots) }),
    ...(builtinDataRoot !== undefined && builtinDataRoot.length > 0
      ? { builtinDataRoots: Object.freeze([builtinDataRoot]) }
      : {}),
    ...(systemDataRoot !== undefined && systemDataRoot.length > 0
      ? { systemDataRoots: Object.freeze([systemDataRoot]) }
      : {}),
  };
}

export function appearancePathOptionsFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): AppearancePathOptions {
  return environmentPathOptions(environment);
}

function parseAppearanceCli(
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv,
): ParsedAppearanceCli {
  const command = arguments_[0];
  if (command === "--help" || command === "-h") {
    return {
      command: "check",
      json: false,
      help: true,
      pathOptions: environmentPathOptions(environment),
    };
  }
  if (command !== "check" && command !== "dump" && command !== "paths") {
    throw new AppearanceCliUsageError(
      command === undefined
        ? "A config command is required."
        : `Unknown config command: ${command}`,
    );
  }

  const environmentOptions = environmentPathOptions(environment);
  let explicitConfigPath = environmentOptions.explicitConfigPath;
  const environmentDataRoots = [
    ...(environmentOptions.explicitDataRoots ?? []),
  ];
  const commandLineDataRoots: string[] = [];
  let isolated = environmentOptions.isolated === true;
  let json = false;
  let help = false;
  for (let index = 1; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--json") json = true;
    else if (argument === "--isolated") isolated = true;
    else if (argument === "--help" || argument === "-h") help = true;
    else if (argument === "--config" || argument === "--data-dir") {
      const value = arguments_[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new AppearanceCliUsageError(`${argument} requires a path.`);
      }
      index += 1;
      if (argument === "--config") explicitConfigPath = value;
      else commandLineDataRoots.push(value);
    } else {
      throw new AppearanceCliUsageError(`Unknown option: ${argument}`);
    }
  }

  return {
    command,
    json,
    help,
    pathOptions: {
      environment,
      isolated,
      ...(explicitConfigPath === undefined
        ? {}
        : { explicitConfigPath }),
      ...(commandLineDataRoots.length + environmentDataRoots.length === 0
        ? {}
        : {
            explicitDataRoots: Object.freeze([
              ...commandLineDataRoots,
              ...environmentDataRoots,
            ]),
          }),
      ...(environmentOptions.builtinDataRoots === undefined
        ? {}
        : { builtinDataRoots: environmentOptions.builtinDataRoots }),
      ...(environmentOptions.systemDataRoots === undefined
        ? {}
        : { systemDataRoots: environmentOptions.systemDataRoots }),
    },
  };
}

function normalizedSettings(config: LoadedAppearanceConfig): object {
  return {
    version: config.settings.version,
    terminal: {
      font: {
        preset: config.settings.terminal.font.preset,
        size: config.settings.terminal.font.size,
        line_height: config.settings.terminal.font.lineHeight,
        features: [...config.settings.terminal.font.features],
      },
    },
    appearance: {
      theme: config.settings.appearance.theme,
      background: {
        preset: config.settings.appearance.background.preset,
        shade: config.settings.appearance.background.shade,
        fps: config.settings.appearance.background.fps,
        render_scale: config.settings.appearance.background.renderScale,
      },
    },
  };
}

function jsonCheck(
  config: LoadedAppearanceConfig,
  resolved: { readonly revision: string },
  assetCount: number,
): object {
  return {
    valid: true,
    settings: normalizedSettings(config),
    layerCount: config.provenance.layers.length,
    dataRootCount: config.dataRoots.length,
    assetCount,
    revision: resolved.revision,
    warnings: config.warnings,
  };
}

function jsonPaths(paths: ResolvedAppearancePaths): object {
  return {
    isolated: paths.isolated,
    configCandidates: paths.configCandidates,
    dataRoots: paths.dataRoots,
    warnings: paths.warnings,
  };
}

function writeHumanPaths(paths: ResolvedAppearancePaths, io: AppearanceCliIo): void {
  io.stdout.write(`isolated: ${paths.isolated ? "yes" : "no"}\n`);
  io.stdout.write("configuration layers (lowest to highest priority):\n");
  if (paths.configCandidates.length === 0) io.stdout.write("  (none)\n");
  for (const candidate of paths.configCandidates) {
    io.stdout.write(
      `  ${candidate.required ? "required" : "optional"} ${candidate.origin}: ${candidate.path}\n`,
    );
  }
  io.stdout.write("asset data roots (highest to lowest priority):\n");
  if (paths.dataRoots.length === 0) io.stdout.write("  (none)\n");
  for (const path of paths.dataRoots) io.stdout.write(`  ${path}\n`);
  for (const warning of paths.warnings) {
    io.stderr.write(`warning: ${warning.message}\n`);
  }
}

export async function runAppearanceConfigCli(
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
  io: AppearanceCliIo = process,
): Promise<number> {
  let parsed: ParsedAppearanceCli;
  try {
    parsed = parseAppearanceCli(arguments_, environment);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`browser-tty config: ${message}\n${USAGE}`);
    return 2;
  }
  if (parsed.help) {
    io.stdout.write(USAGE);
    return 0;
  }

  try {
    const paths = resolveAppearancePaths(parsed.pathOptions);
    if (parsed.command === "paths") {
      if (parsed.json) io.stdout.write(`${JSON.stringify(jsonPaths(paths), null, 2)}\n`);
      else writeHumanPaths(paths, io);
      return 0;
    }

    const config = await loadResolvedAppearanceConfig(paths);
    const registry = await buildAppearanceAssetRegistry(config.dataRoots);
    const resolved = resolveLoadedAppearance(config, registry);
    for (const warning of config.warnings) {
      io.stderr.write(`warning: ${warning.message}\n`);
    }
    if (parsed.command === "check") {
      if (parsed.json) {
        io.stdout.write(
          `${JSON.stringify(jsonCheck(config, resolved, registry.assetCount), null, 2)}\n`,
        );
      }
      else {
        io.stdout.write(
          `browser-tty configuration and referenced bundles are valid (${config.provenance.layers.length} ${config.provenance.layers.length === 1 ? "layer" : "layers"}).\n`,
        );
      }
      return 0;
    }

    if (parsed.json) {
      io.stdout.write(`${JSON.stringify(normalizedSettings(config), null, 2)}\n`);
    }
    else io.stdout.write(stringify(normalizedSettings(config)));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`browser-tty config: ${message}\n`);
    return 1;
  }
}
