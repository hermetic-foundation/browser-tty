import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePublicAppearanceSnapshot } from "../../shared/appearance-protocol.js";
import { buildAppearanceAssetRegistry } from "./asset-registry.js";
import { loadResolvedAppearanceConfig } from "./config-loader.js";
import {
  AppearanceResolutionError,
  legacyAppearanceSnapshot,
  resolveAppearanceCatalog,
  resolveLoadedAppearance,
} from "./resolver.js";
import {
  createAppearanceRuntimeFixture,
  writeTestConfig,
  writeTestFont,
  writeTestTheme,
  writeVideoBackground,
  type AppearanceRuntimeFixture,
} from "./runtime-test-helpers.js";

const fixtures: AppearanceRuntimeFixture[] = [];

async function fixture(): Promise<AppearanceRuntimeFixture> {
  const value = await createAppearanceRuntimeFixture();
  fixtures.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map(({ root }) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

async function resolveFixture(value: AppearanceRuntimeFixture) {
  const config = await loadResolvedAppearanceConfig(value.paths);
  const registry = await buildAppearanceAssetRegistry(config.dataRoots);
  return resolveLoadedAppearance(config, registry);
}

describe("appearance resolver", () => {
  it("resolves defaults into a strict sanitized protocol snapshot", async () => {
    const value = await fixture();
    const snapshot = await resolveFixture(value);

    expect(snapshot.font).toMatchObject({
      preset: "jetbrains-mono-nerd",
      family: expect.stringMatching(/^BrowserTTY-[a-f0-9]{24}$/u),
      size: 14,
      lineHeight: 1.4,
      features: ["liga", "calt"],
    });
    expect(snapshot.font.faces).toHaveLength(4);
    expect(snapshot.theme).toMatchObject({
      preset: "default",
      foreground: "#d8dee9",
    });
    expect(snapshot.background).toEqual({
      kind: "solid",
      preset: "solid",
      shade: 0.55,
      color: "#0b0e14",
    });
    expect(JSON.stringify(snapshot)).not.toContain(value.root);
    expect(snapshot.revision).toMatch(/^[a-f0-9]{64}$/u);
    for (const face of snapshot.font.faces) {
      expect(face.url).toMatch(
        new RegExp(
          `^/api/v1/appearance/assets/${snapshot.revision}/[a-f0-9]{64}$`,
          "u",
        ),
      );
    }
    expect(() =>
      parsePublicAppearanceSnapshot(snapshot, "http://127.0.0.1:3000/"),
    ).not.toThrow();
  });

  it("resolves a muted video and built-in procedural background", async () => {
    const value = await fixture();
    await writeVideoBackground(value.dataRoot);
    await writeTestConfig(value.configPath, { background: "motion" });
    const video = await resolveFixture(value);
    expect(video.background).toMatchObject({
      kind: "video",
      preset: "motion",
      muted: true,
      fit: "cover",
      position: "center",
    });
    if (video.background.kind !== "video") throw new Error("expected video");
    expect(video.background.url).toContain(`/${video.revision}/`);
    expect(video.background.posterUrl).toContain(`/${video.revision}/`);

    const procedural = join(value.dataRoot, "backgrounds", "aurora");
    await mkdir(procedural, { recursive: true });
    await writeFile(
      join(procedural, "background.toml"),
      'version = 1\ntype = "procedural"\npreset = "aurora"\n',
    );
    await writeTestConfig(value.configPath, {
      background: "aurora",
      fps: 24,
      renderScale: 0.5,
    });
    const aurora = await resolveFixture(value);
    expect(aurora.background).toMatchObject({
      kind: "procedural",
      preset: "aurora",
      fps: 24,
      renderScale: 0.5,
    });
    expect(aurora.background).not.toHaveProperty("scene");
    expect(aurora.background).not.toHaveProperty("backend");
  });

  it("resolves inherited named profiles into a catalog while preserving the legacy default projection", async () => {
    const value = await fixture();
    await writeTestTheme(value.dataRoot, "work", "#abcdef");
    const procedural = join(value.dataRoot, "backgrounds", "aurora-webgpu");
    await mkdir(procedural, { recursive: true });
    await writeFile(
      join(procedural, "background.toml"),
      'version = 2\ntype = "procedural"\npreset = "aurora"\nbackend = "webgpu"\n',
    );
    await writeFile(
      value.configPath,
      `version = 2
[terminal.font]
preset = "jetbrains-mono-nerd"
size = 14
features = ["liga", "calt"]

[appearance]
default_profile = "default"
theme = "default"

[appearance.background]
preset = "solid"
shade = 0.6
fps = 20
render_scale = 0.75

[appearance.profiles.default]
label = "Default"

[appearance.profiles.gpu]
label = "GPU"
theme = "work"

[appearance.profiles.gpu.background]
preset = "aurora-webgpu"
shade = 0.4
render_scale = 0.5
`,
    );
    const config = await loadResolvedAppearanceConfig(value.paths);
    const registry = await buildAppearanceAssetRegistry(config.dataRoots);
    const catalog = resolveAppearanceCatalog(config.settings, registry);

    expect(catalog).toMatchObject({
      version: 1,
      defaultProfile: "default",
      font: { preset: "jetbrains-mono-nerd" },
      profiles: [
        {
          id: "default",
          label: "Default",
          theme: { preset: "default" },
          background: { kind: "solid", preset: "solid", shade: 0.6 },
        },
        {
          id: "gpu",
          label: "GPU",
          theme: { preset: "work" },
          background: {
            kind: "procedural",
            preset: "aurora-webgpu",
            scene: "aurora",
            backend: "webgpu",
            shade: 0.4,
            fps: 20,
            renderScale: 0.5,
          },
        },
      ],
    });
    expect(catalog.revision).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(catalog)).not.toContain(value.root);
    const legacy = legacyAppearanceSnapshot(catalog);
    expect(legacy.background).toEqual({
      kind: "solid",
      preset: "solid",
      shade: 0.6,
      color: "#0b0e14",
    });
    expect(legacy.revision).toBe(catalog.revision);
    const legacyGpu = legacyAppearanceSnapshot({
      ...catalog,
      defaultProfile: "gpu",
    });
    expect(legacyGpu.background).toMatchObject({
      kind: "procedural",
      preset: "aurora",
      shade: 0.4,
      fps: 20,
      renderScale: 0.5,
    });
    expect(legacyGpu.background).not.toHaveProperty("scene");
    expect(legacyGpu.background).not.toHaveProperty("backend");
  });

  it.each([
    ["font", { font: "missing-font" }, "terminal.font.preset"],
    ["theme", { theme: "missing-theme" }, "appearance.theme"],
    [
      "background",
      { background: "missing-background" },
      "appearance.background.preset",
    ],
  ] as const)("rejects a missing selected %s with its config key", async (
    _kind,
    options,
    keyPath,
  ) => {
    const value = await fixture();
    await writeTestConfig(value.configPath, options);
    let thrown: unknown;
    try {
      await resolveFixture(value);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AppearanceResolutionError);
    expect((thrown as Error).message).toContain(keyPath);
    expect((thrown as AppearanceResolutionError).preset).toContain("missing-");
  });

  it("changes the revision for settings/assets but only changes family for font content", async () => {
    const value = await fixture();
    const initial = await resolveFixture(value);
    await writeTestConfig(value.configPath, { size: 18 });
    const resized = await resolveFixture(value);
    expect(resized.revision).not.toBe(initial.revision);
    expect(resized.font.family).toBe(initial.font.family);

    await writeTestFont(value.dataRoot, "jetbrains-mono-nerd", "font-v2");
    const changedFont = await resolveFixture(value);
    expect(changedFont.revision).not.toBe(resized.revision);
    expect(changedFont.font.family).not.toBe(resized.font.family);
  });
});
