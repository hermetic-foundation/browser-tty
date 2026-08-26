import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePublicAppearanceSnapshot } from "../../shared/appearance-protocol.js";
import { buildAppearanceAssetRegistry } from "./asset-registry.js";
import { loadResolvedAppearanceConfig } from "./config-loader.js";
import {
  AppearanceResolutionError,
  resolveLoadedAppearance,
} from "./resolver.js";
import {
  createAppearanceRuntimeFixture,
  writeTestConfig,
  writeTestFont,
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
