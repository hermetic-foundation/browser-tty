import { describe, expect, it } from "vitest";
import {
  AppearanceProtocolError,
  parsePublicAppearanceCatalog,
  parsePublicAppearanceSnapshot,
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
    version: 1,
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
        label: "GPU Aurora",
        theme: snapshot.theme,
        background: {
          kind: "procedural",
          preset: "aurora-webgpu",
          scene: "aurora",
          backend: "webgpu",
          shade: 0.6,
          seed: 42,
          fps: 30,
          renderScale: 0.75,
        },
      },
    ],
  };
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
    {
      kind: "procedural",
      preset: "aurora",
      shade: 0.6,
      seed: 42,
      fps: 30,
      renderScale: 0.75,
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
    ["custom procedural shader", (input: any) => {
      input.background = {
        kind: "procedural",
        preset: "custom-shader",
        shade: 0.5,
        seed: 0,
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
      version: 1,
      defaultProfile: "default",
      profiles: [
        { id: "default", label: "Default", background: { kind: "solid" } },
        {
          id: "gpu",
          label: "GPU Aurora",
          background: {
            kind: "procedural",
            preset: "aurora-webgpu",
            scene: "aurora",
            backend: "webgpu",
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

  it.each([
    ["missing default", (input: any) => (input.defaultProfile = "missing")],
    ["duplicate profile", (input: any) => (input.profiles[1].id = "default")],
    ["unsafe label", (input: any) => (input.profiles[0].label = "bad\nlabel")],
    ["oversized label", (input: any) => (input.profiles[0].label = "x".repeat(129))],
    [
      "oversized UTF-8 label",
      (input: any) => (input.profiles[0].label = "💻".repeat(33)),
    ],
    ["custom scene", (input: any) => (input.profiles[1].background.scene = "shader")],
    ["custom backend", (input: any) => (input.profiles[1].background.backend = "script")],
    ["custom code", (input: any) => (input.profiles[1].background.shader = "code")],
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
