import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { serializeAppearanceSettings } from "./config-document.js";
import { DEFAULT_APPEARANCE_SETTINGS } from "./schema.js";
import type { ResolvedAppearancePaths } from "./xdg-paths.js";

const GENERATED_CONFIG_HEADER =
  "# Created by browser-tty on first start; never overwritten automatically.\n";

export type DefaultUserConfigResult =
  | { readonly status: "created"; readonly path: string }
  | { readonly status: "disabled" }
  | { readonly status: "existing" }
  | { readonly status: "unavailable" };

export class DefaultUserConfigError extends Error {
  override readonly name = "DefaultUserConfigError";

  public constructor(
    readonly configPath: string,
    message: string,
    options: { readonly cause?: unknown } = {},
  ) {
    super(`${configPath}: ${message}`, {
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
  }
}

export function defaultUserAppearanceConfigContents(): string {
  return `${GENERATED_CONFIG_HEADER}${serializeAppearanceSettings(
    DEFAULT_APPEARANCE_SETTINGS,
  )}`;
}

function filesystemCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (filesystemCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function syncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, "r");
    await handle.sync();
  } catch {
    // The complete config is already published. Directory fsync is best-effort
    // on filesystems that do not permit syncing an open directory handle.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Materialize canonical defaults for ordinary first startup without masking a
 * system, explicit, or pre-existing user layer.
 */
export async function ensureDefaultUserAppearanceConfig(
  paths: ResolvedAppearancePaths,
): Promise<DefaultUserConfigResult> {
  if (
    paths.isolated ||
    paths.configCandidates.some((candidate) => candidate.origin === "explicit")
  ) {
    return { status: "disabled" };
  }

  const userCandidate = paths.configCandidates.find(
    (candidate) => candidate.origin === "user",
  );
  if (userCandidate === undefined) return { status: "unavailable" };

  try {
    for (const candidate of paths.configCandidates) {
      if (await pathExists(candidate.path)) return { status: "existing" };
    }
  } catch (error) {
    throw new DefaultUserConfigError(
      userCandidate.path,
      "could not inspect existing configuration layers",
      { cause: error },
    );
  }

  const configPath = userCandidate.path;
  const configDirectory = dirname(configPath);
  try {
    const createdDirectory = await mkdir(configDirectory, {
      recursive: true,
      mode: 0o700,
    });
    const directoryStatus = await lstat(configDirectory);
    const currentUid = process.getuid?.();
    if (
      !directoryStatus.isDirectory() ||
      directoryStatus.isSymbolicLink() ||
      (currentUid !== undefined && directoryStatus.uid !== currentUid)
    ) {
      throw new Error(
        "the browser-tty configuration directory must be an owned real directory",
      );
    }
    if (createdDirectory !== undefined) await chmod(configDirectory, 0o700);
  } catch (error) {
    throw new DefaultUserConfigError(
      configPath,
      "could not create a private configuration directory",
      { cause: error },
    );
  }

  const temporaryPath = join(
    configDirectory,
    `.config-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    const handle = await open(
      temporaryPath,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(defaultUserAppearanceConfigContents(), "utf8");
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }

    try {
      // A same-directory hard link atomically publishes a complete file only
      // if no user or concurrent gateway has already claimed the final path.
      await link(temporaryPath, configPath);
    } catch (error) {
      if (filesystemCode(error) === "EEXIST") return { status: "existing" };
      throw error;
    }
    await syncDirectory(configDirectory);
    return { status: "created", path: configPath };
  } catch (error) {
    throw new DefaultUserConfigError(
      configPath,
      "could not atomically create the default configuration",
      { cause: error },
    );
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}
