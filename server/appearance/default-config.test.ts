import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import { appearanceSettingsDocument } from "./config-document.js";
import {
  defaultUserAppearanceConfigContents,
  DefaultUserConfigError,
  ensureDefaultUserAppearanceConfig,
} from "./default-config.js";
import { loadResolvedAppearanceConfig } from "./config-loader.js";
import { DEFAULT_APPEARANCE_SETTINGS } from "./schema.js";
import { resolveAppearancePaths } from "./xdg-paths.js";

const cleanupRoots: string[] = [];

async function testPaths(root: string) {
  const configHome = join(root, "config");
  const systemConfig = join(root, "system-config");
  return {
    configHome,
    systemConfig,
    paths: resolveAppearancePaths({
      environment: {
        HOME: join(root, "home"),
        XDG_CONFIG_HOME: configHome,
        XDG_CONFIG_DIRS: systemConfig,
        XDG_DATA_HOME: join(root, "data"),
        XDG_DATA_DIRS: join(root, "system-data"),
      },
    }),
  };
}

async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "browser-tty-default-config-"));
  cleanupRoots.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(
    cleanupRoots.splice(0).map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("default user appearance config", () => {
  it("atomically materializes the complete canonical defaults", async () => {
    const value = await testPaths(await root());
    const configPath = join(value.configHome, "browser-tty/config.toml");

    await expect(ensureDefaultUserAppearanceConfig(value.paths)).resolves.toEqual({
      status: "created",
      path: configPath,
    });
    expect(await readFile(configPath, "utf8")).toBe(
      defaultUserAppearanceConfigContents(),
    );
    expect(parse(await readFile(configPath, "utf8"))).toEqual(
      appearanceSettingsDocument(DEFAULT_APPEARANCE_SETTINGS),
    );
    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(configPath))).mode & 0o777).toBe(0o700);
    expect(await readdir(dirname(configPath))).toEqual(["config.toml"]);

    const loaded = await loadResolvedAppearanceConfig(value.paths);
    expect(appearanceSettingsDocument(loaded.settings)).toEqual(
      appearanceSettingsDocument(DEFAULT_APPEARANCE_SETTINGS),
    );
    expect(loaded.settings.appearance.profilesExplicit).toBe(true);
    expect(loaded.provenance.layers).toEqual([
      { kind: "file", origin: "user", path: configPath },
    ]);
  });

  it("converges concurrent first starts on one complete file", async () => {
    const value = await testPaths(await root());
    const results = await Promise.all(
      Array.from({ length: 16 }, () =>
        ensureDefaultUserAppearanceConfig(value.paths),
      ),
    );
    expect(results.filter((result) => result.status === "created")).toHaveLength(1);
    expect(results.filter((result) => result.status === "existing")).toHaveLength(15);

    const configDirectory = join(value.configHome, "browser-tty");
    expect(await readdir(configDirectory)).toEqual(["config.toml"]);
    expect(parse(await readFile(join(configDirectory, "config.toml"), "utf8"))).toEqual(
      appearanceSettingsDocument(DEFAULT_APPEARANCE_SETTINGS),
    );
  });

  it("never replaces an existing user entry", async () => {
    const value = await testPaths(await root());
    const configPath = join(value.configHome, "browser-tty/config.toml");
    await mkdir(dirname(configPath), { recursive: true });
    const original = "version = 1\nunknown = true\n";
    await writeFile(configPath, original);

    await expect(ensureDefaultUserAppearanceConfig(value.paths)).resolves.toEqual({
      status: "existing",
    });
    expect(await readFile(configPath, "utf8")).toBe(original);

    await rm(configPath);
    await symlink(join(value.configHome, "missing.toml"), configPath);
    await expect(ensureDefaultUserAppearanceConfig(value.paths)).resolves.toEqual({
      status: "existing",
    });
    expect((await lstat(configPath)).isSymbolicLink()).toBe(true);
  });

  it("does not create a user layer over a system configuration", async () => {
    const value = await testPaths(await root());
    const systemPath = join(value.systemConfig, "browser-tty/config.toml");
    await mkdir(dirname(systemPath), { recursive: true });
    await writeFile(systemPath, "version = 1\n[terminal.font]\nsize = 17\n");

    await expect(ensureDefaultUserAppearanceConfig(value.paths)).resolves.toEqual({
      status: "existing",
    });
    await expect(
      stat(join(value.configHome, "browser-tty/config.toml")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("distinguishes intentional suppression from unavailable user discovery", async () => {
    const value = await testPaths(await root());
    const explicit = resolveAppearancePaths({
      environment: { HOME: join(await root(), "home") },
      explicitConfigPath: join(await root(), "explicit.toml"),
    });
    const isolated = resolveAppearancePaths({ environment: {}, isolated: true });
    const unavailable = resolveAppearancePaths({ environment: {} });

    await expect(ensureDefaultUserAppearanceConfig(explicit)).resolves.toEqual({
      status: "disabled",
    });
    await expect(ensureDefaultUserAppearanceConfig(isolated)).resolves.toEqual({
      status: "disabled",
    });
    await expect(ensureDefaultUserAppearanceConfig(unavailable)).resolves.toEqual({
      status: "unavailable",
    });
    await expect(
      stat(join(value.configHome, "browser-tty/config.toml")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails without clobbering an unsafe configuration directory", async () => {
    const value = await testPaths(await root());
    const configDirectory = join(value.configHome, "browser-tty");
    await mkdir(value.configHome, { recursive: true });
    await writeFile(configDirectory, "not a directory");

    await expect(ensureDefaultUserAppearanceConfig(value.paths)).rejects.toBeInstanceOf(
      DefaultUserConfigError,
    );
    expect(await readFile(configDirectory, "utf8")).toBe("not a directory");
  });
});
