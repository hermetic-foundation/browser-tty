import {
  mkdtemp,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicAppearanceSnapshot } from "../../shared/appearance-protocol.js";
import { AppearanceManager } from "./manager.js";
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
  it("atomically swaps complete candidates and retains last-good on failure", async () => {
    const value = await fixture();
    const errors: unknown[] = [];
    const manager = await AppearanceManager.create(value.paths, {
      watch: false,
      onError: (error) => errors.push(error),
    });
    const snapshots: PublicAppearanceSnapshot[] = [];
    manager.subscribe((snapshot) => snapshots.push(snapshot), true);
    const initialRevision = manager.snapshot.revision;

    await writeTestConfig(value.configPath, { size: 18 });
    expect(await manager.reload()).toBe(true);
    expect(manager.snapshot.font.size).toBe(18);
    expect(manager.snapshot.revision).not.toBe(initialRevision);
    expect(snapshots).toHaveLength(2);

    const lastGoodRevision = manager.snapshot.revision;
    await writeTestConfig(value.configPath, { font: "not-registered" });
    expect(await manager.reload()).toBe(false);
    expect(manager.snapshot.revision).toBe(lastGoodRevision);
    expect(manager.config.settings.terminal.font.size).toBe(18);
    expect(snapshots).toHaveLength(2);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toContain("terminal.font.preset");

    await writeTestConfig(value.configPath, { size: 16 });
    expect(await manager.reload()).toBe(true);
    expect(manager.snapshot.font.size).toBe(16);
    expect(snapshots).toHaveLength(3);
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
});
