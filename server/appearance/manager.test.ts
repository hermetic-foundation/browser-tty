import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicAppearanceSnapshot } from "../../shared/appearance-protocol.js";
import {
  MAX_APPEARANCE_ASSETS_PER_REVISION,
  AppearanceManager,
} from "./manager.js";
import {
  createAppearanceRuntimeFixture,
  writeSolidBackground,
  writeTestConfig,
  writeTestFont,
  writeTestTheme,
  type AppearanceRuntimeFixture,
} from "./runtime-test-helpers.js";
import { resolveAppearancePaths } from "./xdg-paths.js";

const cleanupRoots: string[] = [];

async function fixture(): Promise<AppearanceRuntimeFixture> {
  const value = await createAppearanceRuntimeFixture();
  cleanupRoots.push(value.root);
  return value;
}

afterEach(async () => {
  await Promise.all(
    cleanupRoots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

async function waitFor(
  predicate: () => boolean,
  timeoutMilliseconds = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for appearance reload");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("appearance manager", () => {
  it("bounds four global font faces plus two assets for each profile", () => {
    expect(MAX_APPEARANCE_ASSETS_PER_REVISION).toBe(68);
  });

  it("does not treat inline profile programs as retained file assets", async () => {
    const value = await fixture();
    const code = "export default () => ({ frame() {} });";
    await writeFile(
      value.configPath,
      `version = 3
[appearance]
default_profile = "code"
[appearance.profiles.code]
label = "Code"
[appearance.profiles.code.background.program]
backend = "canvas2d"
code = ${JSON.stringify(code)}
`,
    );
    const manager = await AppearanceManager.create(value.paths, { watch: false });

    expect(manager.lastGoodState.registry.assetCount).toBe(4);
    expect(manager.catalog.profiles[0]?.background).toMatchObject({
      kind: "program",
      preset: "code",
      code,
    });
    expect(manager.snapshot.background).toEqual({
      kind: "solid",
      preset: "solid",
      shade: 0.55,
      color: "#0b0e14",
    });
    await manager.close();
  });

  it("atomically swaps complete candidates and retains last-good on failure", async () => {
    const value = await fixture();
    const errors: unknown[] = [];
    const manager = await AppearanceManager.create(value.paths, {
      watch: false,
      onError: (error) => errors.push(error),
    });
    const snapshots: PublicAppearanceSnapshot[] = [];
    const catalogs: string[] = [];
    manager.subscribe((snapshot) => snapshots.push(snapshot), true);
    manager.subscribeCatalog((catalog) => catalogs.push(catalog.revision), true);
    const initialRevision = manager.snapshot.revision;
    expect(manager.catalog.revision).toBe(initialRevision);

    await writeTestConfig(value.configPath, { size: 18 });
    expect(await manager.reload()).toBe(true);
    expect(manager.snapshot.font.size).toBe(18);
    expect(manager.snapshot.revision).not.toBe(initialRevision);
    expect(manager.catalog.revision).toBe(manager.snapshot.revision);
    expect(snapshots).toHaveLength(2);
    expect(catalogs).toHaveLength(2);

    const lastGoodRevision = manager.snapshot.revision;
    await writeTestConfig(value.configPath, { font: "not-registered" });
    expect(await manager.reload()).toBe(false);
    expect(manager.snapshot.revision).toBe(lastGoodRevision);
    expect(manager.catalog.revision).toBe(lastGoodRevision);
    expect(manager.config.settings.terminal.font.size).toBe(18);
    expect(snapshots).toHaveLength(2);
    expect(catalogs).toHaveLength(2);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain("terminal.font.preset");

    await writeTestConfig(value.configPath, { size: 16 });
    expect(await manager.reload()).toBe(true);
    expect(manager.snapshot.font.size).toBe(16);
    expect(snapshots).toHaveLength(3);
    expect(catalogs).toHaveLength(3);
    await manager.close();
  });

  it("retains the complete last-good catalog when a non-default profile is invalid", async () => {
    const value = await fixture();
    const errors: unknown[] = [];
    const manager = await AppearanceManager.create(value.paths, {
      watch: false,
      onError: (error) => errors.push(error),
    });
    const revision = manager.catalog.revision;
    await writeFile(
      value.configPath,
      `version = 2
[appearance]
default_profile = "default"

[appearance.profiles.default]
label = "Default"

[appearance.profiles.broken]
label = "Broken"

[appearance.profiles.broken.background]
preset = "not-registered"
`,
    );

    expect(await manager.reload()).toBe(false);
    expect(manager.catalog.revision).toBe(revision);
    expect(manager.snapshot.revision).toBe(revision);
    expect(manager.catalog.profiles.map(({ id }) => id)).toEqual(["default"]);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain(
      "appearance.profiles.broken.background.preset",
    );
    await manager.close();
  });

  it("hot reloads changes under a data root without restarting runtime state", async () => {
    const value = await fixture();
    const errors: unknown[] = [];
    const manager = await AppearanceManager.create(value.paths, {
      debounceMilliseconds: 10,
      onError: (error) => errors.push(error),
    });
    const revisions: string[] = [];
    manager.subscribe((snapshot) => revisions.push(snapshot.revision));
    const initialRevision = manager.snapshot.revision;

    await writeTestTheme(value.dataRoot, "default", "#abcdef");
    await waitFor(() => manager.snapshot.theme.foreground === "#abcdef");
    expect(manager.snapshot.revision).not.toBe(initialRevision);
    expect(revisions).toContain(manager.snapshot.revision);

    await writeTestConfig(value.configPath, { size: 19 });
    await waitFor(() => manager.snapshot.font.size === 19);
    expect(revisions).toContain(manager.snapshot.revision);
    expect(errors).toEqual([]);
    await manager.close();
  });

  it("rebinds watchers after an atomic data-root symlink generation swap", async () => {
    const configRoot = await mkdtemp(join(tmpdir(), "browser-tty-config-generation-"));
    const dataParent = await mkdtemp(join(tmpdir(), "browser-tty-data-generation-"));
    cleanupRoots.push(configRoot, dataParent);
    const configPath = join(configRoot, "config.toml");
    const generationOne = join(dataParent, "generation-one");
    const generationTwo = join(dataParent, "generation-two");
    await Promise.all([
      writeTestConfig(configPath),
      writeTestFont(generationOne),
      writeTestTheme(generationOne, "default", "#111111"),
      writeSolidBackground(generationOne),
      writeTestFont(generationTwo),
      writeTestTheme(generationTwo, "default", "#222222"),
      writeSolidBackground(generationTwo),
    ]);
    const current = join(dataParent, "current");
    await symlink(generationOne, current);
    const paths = resolveAppearancePaths({
      environment: {},
      isolated: true,
      explicitConfigPath: configPath,
      explicitDataRoots: [current],
    });
    const errors: unknown[] = [];
    const manager = await AppearanceManager.create(paths, {
      debounceMilliseconds: 10,
      onError: (error) => errors.push(error),
    });
    expect(manager.snapshot.theme.foreground).toBe("#111111");

    const replacement = join(dataParent, "replacement");
    await symlink(generationTwo, replacement);
    await rename(replacement, current);
    await waitFor(() => manager.snapshot.theme.foreground === "#222222");
    expect(errors).toEqual([]);

    // Prove the recursively watched root was rebound to the new generation.
    await writeTestTheme(generationTwo, "default", "#333333");
    await waitFor(() => manager.snapshot.theme.foreground === "#333333");
    await manager.close();
  });

  it("rejects startup when a selected default bundle is absent", async () => {
    const value = await fixture();
    await rm(join(value.dataRoot, "backgrounds", "solid"), {
      recursive: true,
      force: true,
    });
    await expect(
      AppearanceManager.create(value.paths, { watch: false }),
    ).rejects.toThrow(/appearance\.background\.preset.*solid/u);
  });

  it("requires a real config layer and retains last-good when it disappears", async () => {
    const value = await fixture();
    const configHome = join(value.root, "xdg-config");
    const configPath = join(configHome, "browser-tty", "config.toml");
    await mkdir(join(configHome, "browser-tty"), { recursive: true });
    await writeTestConfig(configPath, { size: 17 });
    const paths = resolveAppearancePaths({
      environment: {
        HOME: join(value.root, "home"),
        XDG_CONFIG_HOME: configHome,
        XDG_CONFIG_DIRS: join(value.root, "system-config"),
        XDG_DATA_HOME: join(value.root, "user-data"),
        XDG_DATA_DIRS: join(value.root, "system-data"),
      },
      explicitDataRoots: [value.dataRoot],
    });
    const errors: unknown[] = [];
    const manager = await AppearanceManager.create(paths, {
      onError: (error) => errors.push(error),
      requireConfigLayer: true,
      watch: false,
    });
    expect(manager.snapshot.font.size).toBe(17);
    const revision = manager.snapshot.revision;

    await rm(configPath);
    expect(await manager.reload()).toBe(false);
    expect(manager.snapshot.revision).toBe(revision);
    expect(manager.snapshot.font.size).toBe(17);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain(
      "requires a readable appearance configuration file",
    );

    await manager.close();
    await symlink(join(value.root, "missing.toml"), configPath);
    await expect(
      AppearanceManager.create(paths, {
        requireConfigLayer: true,
        watch: false,
      }),
    ).rejects.toThrow(/requires a readable appearance configuration file/u);
  });
});
