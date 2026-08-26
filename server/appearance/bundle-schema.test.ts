import { describe, expect, it } from "vitest";
import {
  AppearanceBundleSchemaError,
  parseAppearanceBundleManifest,
  validateAppearanceBundleId,
  validateBackgroundBundleManifest,
  validateFontBundleManifest,
  validateThemeBundleManifest,
} from "./bundle-schema.js";

const PALETTE = Array.from({ length: 16 }, (_, index) =>
  `#${index.toString(16).padStart(6, "0")}`,
);

describe("appearance bundle schema", () => {
  it("requires all four WOFF2 font faces", () => {
    expect(
      validateFontBundleManifest({
        version: 1,
        faces: {
          regular: "faces/regular.woff2",
          bold: "faces/bold.woff2",
          italic: "faces/italic.woff2",
          bold_italic: "faces/bold-italic.woff2",
        },
      }),
    ).toEqual({
      version: 1,
      kind: "font",
      faces: {
        regular: "faces/regular.woff2",
        bold: "faces/bold.woff2",
        italic: "faces/italic.woff2",
        boldItalic: "faces/bold-italic.woff2",
      },
    });
    expect(() =>
      validateFontBundleManifest({
        version: 1,
        faces: {
          regular: "regular.woff2",
          bold: "bold.woff2",
          italic: "italic.woff2",
        },
      }),
    ).toThrow(/bold_italic/u);
  });

  it("supports only bounded solid, image, muted-video, and built-in procedural inputs", () => {
    expect(
      validateBackgroundBundleManifest({
        version: 1,
        type: "solid",
        color: "#AABBCC",
      }),
    ).toMatchObject({ kind: "solid", color: "#aabbcc" });
    expect(
      validateBackgroundBundleManifest({
        version: 1,
        type: "image",
        file: "wallpaper/image.webp",
      }),
    ).toMatchObject({ kind: "image", file: "wallpaper/image.webp" });
    expect(() =>
      validateBackgroundBundleManifest({
        version: 1,
        type: "image",
        file: "wallpaper/image.avif",
      }),
    ).toThrow(/PNG, JPEG, WebP, or GIF/u);
    expect(
      validateBackgroundBundleManifest({
        version: 1,
        type: "video",
        file: "ambient.webm",
        poster: "ambient-poster.webp",
      }),
    ).toMatchObject({
      kind: "video",
      file: "ambient.webm",
      poster: "ambient-poster.webp",
    });
    expect(
      validateBackgroundBundleManifest({
        version: 1,
        type: "procedural",
        preset: "aurora",
      }),
    ).toEqual({
      version: 1,
      kind: "procedural",
      preset: "aurora",
      backend: "auto",
    });
    for (const backend of ["auto", "canvas2d", "webgl2", "webgpu"] as const) {
      expect(
        validateBackgroundBundleManifest({
          version: 2,
          type: "procedural",
          preset: "aurora",
          backend,
        }),
      ).toEqual({
        version: 2,
        kind: "procedural",
        preset: "aurora",
        backend,
      });
    }

    expect(() =>
      validateBackgroundBundleManifest({
        version: 1,
        type: "video",
        file: "ambient.webm",
        muted: false,
      }),
    ).toThrow(/unknown key/u);
    expect(() =>
      validateBackgroundBundleManifest({
        version: 1,
        type: "procedural",
        preset: "aurora",
        shader_source: "void main() {}",
      }),
    ).toThrow(/unknown key/u);
    expect(() =>
      validateBackgroundBundleManifest({
        version: 1,
        type: "procedural",
        preset: "user-shader",
      }),
    ).toThrow(/aurora/u);
    expect(() =>
      validateBackgroundBundleManifest({
        version: 2,
        type: "procedural",
        preset: "aurora",
        backend: "javascript",
      }),
    ).toThrow(/canvas2d/u);
    expect(() =>
      validateBackgroundBundleManifest({
        version: 2,
        type: "procedural",
        preset: "aurora",
        backend: "webgpu",
        shader: "@fragment fn main() {}",
      }),
    ).toThrow(/unknown key/u);
  });

  it.each([
    "/absolute/image.png",
    "../image.png",
    "nested/../../image.png",
    "https://example.test/image.png",
    "file:image.png",
    "nested\\image.png",
    "image\u0000.png",
    "image\n.png",
  ])("rejects unsafe asset reference %j", (file) => {
    expect(() =>
      validateBackgroundBundleManifest({ version: 1, type: "image", file }),
    ).toThrow(AppearanceBundleSchemaError);
  });

  it("requires exact RGB colors and all 16 terminal palette colors", () => {
    expect(
      validateThemeBundleManifest({
        version: 1,
        foreground: "#DDEEFF",
        background: "#001122",
        cursor: "#ffffff",
        muted: "#334455",
        border: "#667788",
        palette: PALETTE,
      }),
    ).toMatchObject({
      kind: "theme",
      foreground: "#ddeeff",
      palette: PALETTE,
    });
    expect(() =>
      validateThemeBundleManifest({
        version: 1,
        foreground: "rgb(1, 2, 3)",
        background: "#001122",
        cursor: "#ffffff",
        muted: "#334455",
        border: "#667788",
        palette: PALETTE,
      }),
    ).toThrow(/#RRGGBB/u);
    expect(() =>
      validateThemeBundleManifest({
        version: 1,
        foreground: "#ddeeff",
        background: "#001122",
        cursor: "#ffffff",
        muted: "#334455",
        border: "#667788",
        palette: PALETTE.slice(0, 15),
      }),
    ).toThrow(/exactly 16/u);
  });

  it("bounds logical IDs and rejects unknown versions and keys", () => {
    expect(validateAppearanceBundleId("jetbrains-mono_nerd.v1")).toBe(
      "jetbrains-mono_nerd.v1",
    );
    for (const id of ["../font", "Uppercase", "a".repeat(65), "font/name"] ) {
      expect(() => validateAppearanceBundleId(id)).toThrow(
        AppearanceBundleSchemaError,
      );
    }
    expect(() =>
      validateFontBundleManifest({ version: 2, faces: {} }),
    ).toThrow(/must equal 1/u);
    expect(() =>
      validateThemeBundleManifest({
        version: 1,
        foreground: "#ddeeff",
        background: "#001122",
        cursor: "#ffffff",
        muted: "#334455",
        border: "#667788",
        palette: PALETTE,
        remote_url: "https://example.test/theme",
      }),
    ).toThrow(/unknown key/u);
  });

  it("parses strict TOML and attributes diagnostics to the manifest", () => {
    expect(
      parseAppearanceBundleManifest(
        "background",
        'version = 1\ntype = "solid"\ncolor = "#010203"\n',
        "/data/background.toml",
      ),
    ).toMatchObject({ kind: "solid", color: "#010203" });
    expect(() =>
      parseAppearanceBundleManifest(
        "background",
        'version = 1\ntype = "image"\nfile = "https://example.test/x.png"\n',
        "/data/background.toml",
      ),
    ).toThrow(/^\/data\/background\.toml: bundle\.file:/u);
  });
});
