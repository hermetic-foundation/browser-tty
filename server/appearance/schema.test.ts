import { describe, expect, it } from "vitest";
import {
  APPEARANCE_CONFIG_VERSION,
  DEFAULT_APPEARANCE_SETTINGS,
  MAX_APPEARANCE_PROGRAM_CODE_BYTES,
  MAX_APPEARANCE_PROFILES,
  AppearanceSchemaError,
  assertValidAppearanceSettings,
  appearanceLayerSettingPaths,
  mergeAppearanceConfigLayer,
  validateAppearanceConfigLayer,
} from "./schema.js";

describe("appearance configuration schema", () => {
  it("normalizes every supported setting and merges it over defaults", () => {
    const layer = validateAppearanceConfigLayer({
      version: APPEARANCE_CONFIG_VERSION,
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
      version: 3,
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
        defaultProfile: "default",
        profiles: { default: { label: "Default" } },
        profilesExplicit: false,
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

  it.each([{}, { version: 4 }, { version: "1" }, { version: 1.1 }])(
    "requires exact supported schema version for %j",
    (value) => {
      expect(() => validateAppearanceConfigLayer(value)).toThrow(
        AppearanceSchemaError,
      );
    },
  );

  it("merges version 2 profile overrides while preserving version 1 aliases as the final inherited base", () => {
    const legacy = validateAppearanceConfigLayer({
      version: 1,
      appearance: {
        theme: "legacy-theme",
        background: { shade: 0.7, fps: 24 },
      },
    });
    const profiles = validateAppearanceConfigLayer({
      version: 2,
      appearance: {
        default_profile: "work",
        profiles: {
          default: {
            label: "Default still",
            background: { preset: "still" },
          },
          work: {
            label: "Work ✨",
            theme: "work-theme",
            background: { preset: "work-motion", render_scale: 0.5 },
          },
        },
      },
    });
    const settings = mergeAppearanceConfigLayer(
      mergeAppearanceConfigLayer(DEFAULT_APPEARANCE_SETTINGS, legacy),
      profiles,
    );
    assertValidAppearanceSettings(settings);

    expect(settings).toMatchObject({
      version: 3,
      appearance: {
        theme: "legacy-theme",
        background: { preset: "solid", shade: 0.7, fps: 24 },
        defaultProfile: "work",
        profiles: {
          default: {
            label: "Default still",
            background: { preset: "still" },
          },
          work: {
            label: "Work ✨",
            theme: "work-theme",
            background: { preset: "work-motion", renderScale: 0.5 },
          },
        },
        profilesExplicit: true,
      },
    });
    expect(appearanceLayerSettingPaths(profiles)).toEqual([
      "appearance.default_profile",
      "appearance.profiles.default.label",
      "appearance.profiles.default.background.preset",
      "appearance.profiles.work.label",
      "appearance.profiles.work.theme",
      "appearance.profiles.work.background.preset",
      "appearance.profiles.work.background.render_scale",
    ]);
    expect(Object.isFrozen(settings.appearance.profiles)).toBe(true);
    expect(Object.isFrozen(settings.appearance.profiles.work?.background)).toBe(
      true,
    );
  });

  it("accepts bounded version 3 profile programs and switches sources atomically", () => {
    const code = "export default () => ({ frame() {} });\n";
    const programLayer = validateAppearanceConfigLayer({
      version: 3,
      appearance: {
        default_profile: "waves",
        profiles: {
          waves: {
            label: "Waves",
            background: {
              program: { backend: "webgl2", code },
              shade: 0.4,
              fps: 24,
              render_scale: 0.5,
            },
          },
        },
      },
    });
    const programmed = mergeAppearanceConfigLayer(
      DEFAULT_APPEARANCE_SETTINGS,
      programLayer,
    );

    expect(programmed.appearance.profiles).toEqual({
      waves: {
        label: "Waves",
        background: {
          program: { backend: "webgl2", code },
          shade: 0.4,
          fps: 24,
          renderScale: 0.5,
        },
      },
    });
    expect(appearanceLayerSettingPaths(programLayer)).toEqual([
      "appearance.default_profile",
      "appearance.profiles.waves.label",
      "appearance.profiles.waves.background.program.backend",
      "appearance.profiles.waves.background.program.code",
      "appearance.profiles.waves.background.shade",
      "appearance.profiles.waves.background.fps",
      "appearance.profiles.waves.background.render_scale",
    ]);
    expect(
      Object.isFrozen(
        programmed.appearance.profiles.waves?.background?.program,
      ),
    ).toBe(true);

    const numericOverride = mergeAppearanceConfigLayer(
      programmed,
      validateAppearanceConfigLayer({
        version: 3,
        appearance: {
          profiles: { waves: { background: { shade: 0.7 } } },
        },
      }),
    );
    expect(numericOverride.appearance.profiles.waves?.background).toEqual({
      program: { backend: "webgl2", code },
      shade: 0.7,
      fps: 24,
      renderScale: 0.5,
    });

    const presetOverride = mergeAppearanceConfigLayer(
      numericOverride,
      validateAppearanceConfigLayer({
        version: 3,
        appearance: {
          profiles: { waves: { background: { preset: "still" } } },
        },
      }),
    );
    expect(presetOverride.appearance.profiles.waves?.background).toEqual({
      preset: "still",
      shade: 0.7,
      fps: 24,
      renderScale: 0.5,
    });

    const replacementCode = "export default () => ({ frame() {} });";
    const programOverride = mergeAppearanceConfigLayer(
      presetOverride,
      validateAppearanceConfigLayer({
        version: 3,
        appearance: {
          profiles: {
            waves: {
              background: {
                program: { backend: "canvas2d", code: replacementCode },
              },
            },
          },
        },
      }),
    );
    expect(programOverride.appearance.profiles.waves?.background).toEqual({
      program: { backend: "canvas2d", code: replacementCode },
      shade: 0.7,
      fps: 24,
      renderScale: 0.5,
    });
  });

  it("keeps executable programs profile-local, versioned, complete, and bounded", () => {
    const profile = (program: unknown, version = 3) => ({
      version,
      appearance: {
        profiles: { default: { background: { program } } },
      },
    });
    for (const value of [
      profile({ backend: "canvas2d", code: "draw();" }, 2),
      {
        version: 3,
        appearance: {
          background: {
            program: { backend: "canvas2d", code: "draw();" },
          },
        },
      },
      profile({ backend: "auto", code: "draw();" }),
      profile({ backend: "canvas2d" }),
      profile({ code: "draw();" }),
      profile({ backend: "canvas2d", code: "  \n\t" }),
      profile({
        backend: "canvas2d",
        code: "x".repeat(MAX_APPEARANCE_PROGRAM_CODE_BYTES + 1),
      }),
      {
        version: 3,
        appearance: {
          profiles: {
            default: {
              background: {
                preset: "solid",
                program: { backend: "canvas2d", code: "draw();" },
              },
            },
          },
        },
      },
    ]) {
      expect(() => validateAppearanceConfigLayer(value)).toThrow(
        AppearanceSchemaError,
      );
    }

    expect(() =>
      validateAppearanceConfigLayer(
        profile({
          backend: "webgpu",
          code: "é".repeat(MAX_APPEARANCE_PROGRAM_CODE_BYTES / 2),
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateAppearanceConfigLayer(
        profile({
          backend: "webgpu",
          code: `é${"x".repeat(MAX_APPEARANCE_PROGRAM_CODE_BYTES - 1)}`,
        }),
      ),
    ).toThrow(/UTF-8 string/u);
  });

  it("replaces the implicit profile catalog once, then merges later explicit layers by ID", () => {
    const firstProfiles = Object.fromEntries(
      Array.from({ length: MAX_APPEARANCE_PROFILES }, (_, index) => [
        `p${index}`,
        index === 0 ? { label: "Primary" } : {},
      ]),
    );
    const first = mergeAppearanceConfigLayer(
      DEFAULT_APPEARANCE_SETTINGS,
      validateAppearanceConfigLayer({
        version: 2,
        appearance: {
          default_profile: "p0",
          profiles: firstProfiles,
        },
      }),
    );

    expect(Object.keys(first.appearance.profiles)).toHaveLength(
      MAX_APPEARANCE_PROFILES,
    );
    expect(first.appearance.profiles.default).toBeUndefined();
    expect(first.appearance.profilesExplicit).toBe(true);
    expect(() => assertValidAppearanceSettings(first)).not.toThrow();

    const merged = mergeAppearanceConfigLayer(
      first,
      validateAppearanceConfigLayer({
        version: 2,
        appearance: {
          profiles: { p0: { theme: "later-theme" } },
        },
      }),
    );
    expect(merged.appearance.profiles.p0).toEqual({
      label: "Primary",
      theme: "later-theme",
    });

    expect(() =>
      mergeAppearanceConfigLayer(
        merged,
        validateAppearanceConfigLayer({
          version: 2,
          appearance: { profiles: { overflow: {} } },
        }),
      ),
    ).toThrow(/merged configuration contains more than 32 profiles/u);
  });

  it("rejects unsafe labels, too many profiles, and a missing final default", () => {
    expect(() =>
      validateAppearanceConfigLayer({
        version: 2,
        appearance: {
          profiles: { test: { label: "é".repeat(64) } },
        },
      }),
    ).not.toThrow();
    for (const label of ["", "   ", "bad\nlabel", "\u202eunsafe", "x".repeat(129)]) {
      expect(() =>
        validateAppearanceConfigLayer({
          version: 2,
          appearance: { profiles: { test: { label } } },
        }),
      ).toThrow(AppearanceSchemaError);
    }
    expect(() =>
      validateAppearanceConfigLayer({
        version: 2,
        appearance: {
          profiles: { test: { label: "é".repeat(65) } },
        },
      }),
    ).toThrow(AppearanceSchemaError);
    expect(() =>
      validateAppearanceConfigLayer({
        version: 2,
        appearance: {
          profiles: Object.fromEntries(
            Array.from({ length: MAX_APPEARANCE_PROFILES + 1 }, (_, index) => [
              `p${index}`,
              {},
            ]),
          ),
        },
      }),
    ).toThrow(/at most 32 profiles/u);
    const missing = mergeAppearanceConfigLayer(
      DEFAULT_APPEARANCE_SETTINGS,
      validateAppearanceConfigLayer({
        version: 2,
        appearance: { default_profile: "missing" },
      }),
    );
    expect(() => assertValidAppearanceSettings(missing)).toThrow(
      /default_profile.*missing/u,
    );
    const empty = mergeAppearanceConfigLayer(
      DEFAULT_APPEARANCE_SETTINGS,
      validateAppearanceConfigLayer({
        version: 2,
        appearance: { profiles: {} },
      }),
    );
    expect(empty.appearance.profiles).toEqual({});
    expect(() => assertValidAppearanceSettings(empty)).toThrow(
      /default_profile.*default/u,
    );
  });

  it.each([
    { version: 1, unexpected: true },
    { version: 1, terminal: { unexpected: true } },
    { version: 1, terminal: { font: { family: "unsafe" } } },
    { version: 1, appearance: { unexpected: true } },
    { version: 1, appearance: { background: { source: "https://x" } } },
    {
      version: 2,
      appearance: { profiles: { work: { font: "profile-font" } } },
    },
    {
      version: 2,
      appearance: {
        profiles: { work: { background: { shader: "custom-code" } } },
      },
    },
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
