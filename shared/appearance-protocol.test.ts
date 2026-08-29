import { describe, expect, it } from "vitest";
import {
  MAX_PUBLIC_APPEARANCE_CATALOG_BYTES,
  MAX_PUBLIC_APPEARANCE_PROGRAM_CODE_BYTES,
  AppearanceProtocolError,
  parseLegacyPublicAppearanceCatalog,
  parsePublicAppearanceCatalog,
  parsePublicAppearanceSnapshot,
  projectLegacyPublicAppearanceCatalog,
} from "./appearance-protocol.js";

const revision = "a".repeat(64);
const asset = (id: string) =>
  `/api/v1/appearance/assets/${revision}/${id.repeat(32)}`;

function validSnapshot(): Record<string, unknown> {
  return {
    version: 1,
    revision,
    font: {
      preset: "jetbrains-mono-nerd",
      family: "BrowserTTY-aaaaaaaaaaaa",
      size: 14,
      lineHeight: 1.4,
      features: ["liga", "calt"],
      faces: [
        { weight: 400, style: "normal", url: asset("1") },
        { weight: 700, style: "normal", url: asset("2") },
        { weight: 400, style: "italic", url: asset("3") },
        { weight: 700, style: "italic", url: asset("4") },
      ],
    },
    theme: {
      preset: "default",
      foreground: "#D8DEE9",
      background: "#0B0E14",
      cursor: "#E6EDF3",
      muted: "#738091",
      border: "#1D2430",
      palette: Array.from({ length: 16 }, (_, index) =>
        `#${index.toString(16).padStart(6, "0")}`,
      ),
    },
    background: {
      kind: "solid",
      preset: "solid",
      shade: 0.55,
      color: "#0B0E14",
    },
  };
}

function validCatalog(): Record<string, unknown> {
  const snapshot = validSnapshot();
  return {
    version: 2,
    revision,
    defaultProfile: "default",
    font: snapshot.font,
    profiles: [
      {
        id: "default",
        label: "Default",
        theme: snapshot.theme,
        background: snapshot.background,
      },
      {
        id: "gpu",
        label: "GPU Program",
        theme: snapshot.theme,
        background: {
          kind: "program",
          preset: "gpu",
          backend: "webgpu",
          code: "export default () => ({ frame() {} });",
          shade: 0.6,
          fps: 30,
          renderScale: 0.75,
        },
      },
    ],
  };
}

function catalogWithSerializedBytes(targetBytes: number): Record<string, unknown> {
  const input = validCatalog() as any;
  const template = input.profiles[1];
  input.defaultProfile = "p0";
  input.profiles = Array.from({ length: 4 }, (_, index) => {
    const id = `p${index}`;
    return {
      ...template,
      id,
      label: `Program ${index}`,
      background: { ...template.background, preset: id, code: "x" },
    };
  });
  const encoder = new TextEncoder();
  let remaining = targetBytes - encoder.encode(JSON.stringify(input)).byteLength;
  if (remaining < 0) throw new Error("target is smaller than the catalog fixture");
  for (const profile of input.profiles) {
    const extra = Math.min(
      remaining,
      MAX_PUBLIC_APPEARANCE_PROGRAM_CODE_BYTES - 1,
    );
    profile.background.code += "x".repeat(extra);
    remaining -= extra;
  }
  if (remaining !== 0) throw new Error("target exceeds the catalog fixture capacity");
  return input;
}

describe("public appearance protocol", () => {
  it("validates, normalizes, copies, and freezes a complete snapshot", () => {
    const input = validSnapshot();
    const parsed = parsePublicAppearanceSnapshot(
      input,
      "http://127.0.0.1:3000/terminal",
    );

    expect(parsed.theme.foreground).toBe("#d8dee9");
    expect(parsed.theme.palette).toHaveLength(16);
    expect(parsed.font.faces.map(({ weight, style }) => [weight, style])).toEqual([
      [400, "normal"],
      [700, "normal"],
      [400, "italic"],
      [700, "italic"],
    ]);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.font.faces)).toBe(true);
    expect(Object.isFrozen(parsed.theme.palette)).toBe(true);
    (input.theme as { foreground: string }).foreground = "#ffffff";
    expect(parsed.theme.foreground).toBe("#d8dee9");
  });

  it.each([
    {
      kind: "image",
      preset: "mountains",
      shade: 0.4,
      url: asset("5"),
      fit: "cover",
      position: "center",
    },
    {
      kind: "video",
      preset: "clouds",
      shade: 0.5,
      url: asset("6"),
      posterUrl: asset("7"),
      fit: "contain",
      position: "bottom-right",
      muted: true,
    },
  ])("accepts the resolved $kind background", (background) => {
    const input = validSnapshot();
    input.background = background;
    expect(
      parsePublicAppearanceSnapshot(input, "http://127.0.0.1:3000/")
        .background,
    ).toMatchObject(background);
  });

  it.each([
    ["version", (input: any) => (input.version = 2)],
    ["revision", (input: any) => (input.revision = "A".repeat(64))],
    ["unknown root key", (input: any) => (input.path = "/etc/passwd")],
    ["unsafe family", (input: any) => (input.font.family = "font'; url(x)")],
    ["duplicate feature", (input: any) => (input.font.features = ["liga", "liga"])],
    ["missing face", (input: any) => input.font.faces.pop()],
    ["duplicate face", (input: any) => (input.font.faces[3] = input.font.faces[0])],
    ["palette length", (input: any) => input.theme.palette.pop()],
    ["unknown theme key", (input: any) => (input.theme.css = "body{}")],
    ["background URL", (input: any) => {
      input.background = {
        kind: "image",
        preset: "bad",
        shade: 0.5,
        url: "https://example.test/tracker.png",
        fit: "cover",
        position: "center",
      };
    }],
    ["asset query", (input: any) => {
      input.font.faces[0].url += "?token=secret";
    }],
    ["asset revision", (input: any) => {
      input.font.faces[0].url = input.font.faces[0].url.replace(revision, "b".repeat(64));
    }],
    ["unmuted video", (input: any) => {
      input.background = {
        kind: "video",
        preset: "bad-video",
        shade: 0.5,
        url: asset("8"),
        fit: "cover",
        position: "center",
        muted: false,
      };
    }],
    ["program in the legacy snapshot", (input: any) => {
      input.background = {
        kind: "program",
        preset: "default",
        backend: "canvas2d",
        code: "export default () => ({});",
        shade: 0.5,
        fps: 30,
        renderScale: 0.75,
      };
    }],
  ])("rejects %s", (_label, mutate) => {
    const input = validSnapshot();
    mutate(input);
    expect(() =>
      parsePublicAppearanceSnapshot(input, "http://127.0.0.1:3000/"),
    ).toThrow(AppearanceProtocolError);
  });

  it("rejects a registered-looking route on a foreign base origin", () => {
    const input = validSnapshot();
    (input.font as any).faces[0].url =
      `//evil.test/api/v1/appearance/assets/${revision}/${"1".repeat(32)}`;
    expect(() =>
      parsePublicAppearanceSnapshot(input, "http://127.0.0.1:3000/"),
    ).toThrow(AppearanceProtocolError);
  });

  it("validates and freezes a bounded multi-profile catalog", () => {
    const input = validCatalog();
    const catalog = parsePublicAppearanceCatalog(
      input,
      "http://127.0.0.1:3000/terminal",
    );
    expect(catalog).toMatchObject({
      version: 2,
      defaultProfile: "default",
      profiles: [
        { id: "default", label: "Default", background: { kind: "solid" } },
        {
          id: "gpu",
          label: "GPU Program",
          background: {
            kind: "program",
            preset: "gpu",
            backend: "webgpu",
            code: "export default () => ({ frame() {} });",
          },
        },
      ],
    });
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.profiles)).toBe(true);
    expect(Object.isFrozen(catalog.profiles[1]?.background)).toBe(true);
  });

  it("accepts exactly 32 profiles and rejects empty or oversized catalogs", () => {
    const exact = validCatalog() as any;
    const template = exact.profiles[0];
    exact.defaultProfile = "p0";
    exact.profiles = Array.from({ length: 32 }, (_, index) => ({
      ...template,
      id: `p${index}`,
      label: `Profile ${index}`,
    }));
    expect(
      parsePublicAppearanceCatalog(exact, "http://127.0.0.1:3000/")
        .profiles,
    ).toHaveLength(32);

    for (const count of [0, 33]) {
      const invalid = { ...exact, profiles: exact.profiles.slice(0, count) };
      if (count === 33) invalid.profiles.push({ ...template, id: "overflow" });
      expect(() =>
        parsePublicAppearanceCatalog(invalid, "http://127.0.0.1:3000/"),
      ).toThrow(/between 1 and 32 profiles/u);
    }
  });

  it("projects programs to theme-colored solids in a strict legacy catalog", () => {
    const catalog = parsePublicAppearanceCatalog(
      validCatalog(),
      "http://127.0.0.1:3000/",
    );
    const legacy = projectLegacyPublicAppearanceCatalog(
      catalog,
      "http://127.0.0.1:3000/",
    );

    expect(legacy.version).toBe(1);
    expect(legacy.revision).toBe(catalog.revision);
    expect(legacy.profiles[0]).toEqual(catalog.profiles[0]);
    expect(legacy.profiles[1]?.background).toEqual({
      kind: "solid",
      preset: "solid",
      shade: 0.6,
      color: "#0b0e14",
    });
    expect(Object.isFrozen(legacy.profiles[1]?.background)).toBe(true);
    expect(() =>
      parseLegacyPublicAppearanceCatalog(
        { ...legacy, profiles: catalog.profiles },
        "http://127.0.0.1:3000/",
      ),
    ).toThrow(/solid, image, or video/u);
  });

  it("bounds the exact normalized UTF-8 JSON catalog size", () => {
    const exact = parsePublicAppearanceCatalog(
      catalogWithSerializedBytes(MAX_PUBLIC_APPEARANCE_CATALOG_BYTES),
      "http://127.0.0.1:3000/",
    );
    expect(new TextEncoder().encode(JSON.stringify(exact))).toHaveLength(
      MAX_PUBLIC_APPEARANCE_CATALOG_BYTES,
    );

    const oneByteOver = catalogWithSerializedBytes(
      MAX_PUBLIC_APPEARANCE_CATALOG_BYTES,
    ) as any;
    oneByteOver.profiles[3].background.code += "x";
    expect(() =>
      parsePublicAppearanceCatalog(oneByteOver, "http://127.0.0.1:3000/"),
    ).toThrow(/serialized normalized catalog/u);

    const escaped = validCatalog() as any;
    escaped.profiles[1].background.code = "\0".repeat(100_000);
    expect(new TextEncoder().encode(escaped.profiles[1].background.code))
      .toHaveLength(100_000);
    expect(() =>
      parsePublicAppearanceCatalog(escaped, "http://127.0.0.1:3000/"),
    ).toThrow(/serialized normalized catalog/u);
  });

  it.each([
    ["missing default", (input: any) => (input.defaultProfile = "missing")],
    ["duplicate profile", (input: any) => (input.profiles[1].id = "default")],
    ["unsafe label", (input: any) => (input.profiles[0].label = "bad\nlabel")],
    ["oversized label", (input: any) => (input.profiles[0].label = "x".repeat(129))],
    [
      "oversized UTF-8 label",
      (input: any) => (input.profiles[0].label = "💻".repeat(33)),
    ],
    ["custom backend", (input: any) => (input.profiles[1].background.backend = "script")],
    ["program preset mismatch", (input: any) => (input.profiles[1].background.preset = "default")],
    ["missing code", (input: any) => delete input.profiles[1].background.code],
    ["blank code", (input: any) => (input.profiles[1].background.code = "  \n")],
    ["unknown program key", (input: any) => (input.profiles[1].background.shader = "code")],
    [
      "oversized program code",
      (input: any) =>
        (input.profiles[1].background.code =
          "x".repeat(MAX_PUBLIC_APPEARANCE_PROGRAM_CODE_BYTES + 1)),
    ],
  ])("rejects catalog %s", (_label, mutate) => {
    const input = validCatalog();
    mutate(input);
    expect(() =>
      parsePublicAppearanceCatalog(input, "http://127.0.0.1:3000/"),
    ).toThrow(AppearanceProtocolError);
  });

  it("reports profile-local catalog paths for theme and background failures", () => {
    const invalidFont = validCatalog() as any;
    invalidFont.font.size = 1;
    expect(() =>
      parsePublicAppearanceCatalog(invalidFont, "http://127.0.0.1:3000/"),
    ).toThrow(/catalog\.font\.size/u);

    const invalidTheme = validCatalog() as any;
    invalidTheme.profiles[0].theme.foreground = "transparent";
    expect(() =>
      parsePublicAppearanceCatalog(invalidTheme, "http://127.0.0.1:3000/"),
    ).toThrow(/catalog\.profiles\[0\]\.theme\.foreground/u);

    const invalidBackground = validCatalog() as any;
    invalidBackground.profiles[0].background.color = "transparent";
    expect(() =>
      parsePublicAppearanceCatalog(
        invalidBackground,
        "http://127.0.0.1:3000/",
      ),
    ).toThrow(/catalog\.profiles\[0\]\.background\.color/u);
  });
});
