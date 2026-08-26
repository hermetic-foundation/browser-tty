import { describe, expect, it } from "vitest";
import {
  DEFAULT_APPEARANCE_SETTINGS,
  AppearanceSchemaError,
  appearanceLayerSettingPaths,
  mergeAppearanceConfigLayer,
  validateAppearanceConfigLayer,
} from "./schema.js";

describe("appearance configuration schema", () => {
  it("normalizes every supported setting and merges it over defaults", () => {
    const layer = validateAppearanceConfigLayer({
      version: 1,
      terminal: {
        font: {
          preset: "custom-font",
          size: 16.5,
          line_height: 1.25,
          features: ["liga", "ss01"],
        },
      },
      appearance: {
        theme: "custom-theme",
        background: {
          preset: "night-sky",
          shade: 0.6,
          fps: 24,
          render_scale: 0.5,
        },
      },
    });
    const settings = mergeAppearanceConfigLayer(
      DEFAULT_APPEARANCE_SETTINGS,
      layer,
    );

    expect(settings).toEqual({
      version: 1,
      terminal: {
        font: {
          preset: "custom-font",
          size: 16.5,
          lineHeight: 1.25,
          features: ["liga", "ss01"],
        },
      },
      appearance: {
        theme: "custom-theme",
        background: {
          preset: "night-sky",
          shade: 0.6,
          fps: 24,
          renderScale: 0.5,
        },
      },
    });
    expect(appearanceLayerSettingPaths(layer)).toEqual([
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
    expect(Object.isFrozen(settings)).toBe(true);
    expect(Object.isFrozen(settings.terminal.font.features)).toBe(true);
    expect(Object.isFrozen(settings.appearance.background)).toBe(true);
  });

  it.each([{}, { version: 2 }, { version: "1" }, { version: 1.1 }])(
    "requires exact schema version 1 for %j",
    (value) => {
      expect(() => validateAppearanceConfigLayer(value)).toThrow(
        AppearanceSchemaError,
      );
    },
  );

  it.each([
    { version: 1, unexpected: true },
    { version: 1, terminal: { unexpected: true } },
    { version: 1, terminal: { font: { family: "unsafe" } } },
    { version: 1, appearance: { unexpected: true } },
    { version: 1, appearance: { background: { source: "https://x" } } },
  ])("rejects unknown keys instead of silently ignoring %j", (value) => {
    expect(() => validateAppearanceConfigLayer(value)).toThrow(/unknown key/u);
  });

  it.each([
    { version: 1, terminal: { font: { preset: "../font" } } },
    { version: 1, terminal: { font: { size: Number.NaN } } },
    { version: 1, terminal: { font: { size: 100 } } },
    { version: 1, terminal: { font: { line_height: 0.5 } } },
    { version: 1, terminal: { font: { features: ["ligature"] } } },
    { version: 1, terminal: { font: { features: ["liga", "liga"] } } },
    { version: 1, appearance: { background: { shade: 1.1 } } },
    { version: 1, appearance: { background: { fps: 2.5 } } },
    { version: 1, appearance: { background: { render_scale: 0.1 } } },
  ])("rejects an unsafe or unbounded value in %j", (value) => {
    expect(() => validateAppearanceConfigLayer(value)).toThrow(
      AppearanceSchemaError,
    );
  });

  it("copies feature arrays instead of retaining mutable input", () => {
    const features = ["liga"];
    const layer = validateAppearanceConfigLayer({
      version: 1,
      terminal: { font: { features } },
    });
    features.push("calt");

    expect(layer.terminal?.font?.features).toEqual(["liga"]);
    expect(Object.isFrozen(layer.terminal?.font?.features)).toBe(true);
  });

  it("accepts only plain objects as TOML tables", () => {
    expect(() =>
      validateAppearanceConfigLayer({
        version: 1,
        terminal: { font: new Date() },
      }),
    ).toThrow(/must be a table/u);
  });
});
