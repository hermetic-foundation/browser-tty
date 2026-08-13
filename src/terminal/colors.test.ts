import { describe, expect, it } from "vitest";
import {
  CELL_FLAGS,
  indexedColorToCss,
  packedRgbToCss,
  resolveCellAppearance,
} from "./colors.js";

describe("terminal colors", () => {
  it("resolves the ANSI, color-cube, and grayscale palettes", () => {
    expect(indexedColorToCss(3)).toBe("var(--terminal-color-3)");
    expect(indexedColorToCss(16)).toBe("rgb(0,0,0)");
    expect(indexedColorToCss(21)).toBe("rgb(0,0,255)");
    expect(indexedColorToCss(231)).toBe("rgb(255,255,255)");
    expect(indexedColorToCss(232)).toBe("rgb(8,8,8)");
    expect(indexedColorToCss(255)).toBe("rgb(238,238,238)");
    expect(indexedColorToCss(256)).toBeUndefined();
  });

  it("resolves packed true color", () => {
    expect(packedRgbToCss(0x12abef)).toBe("rgb(18,171,239)");
  });

  it("combines text attributes and inverse defaults", () => {
    const appearance = resolveCellAppearance({
      char: 65,
      fg: 256,
      bg: 256,
      flags:
        CELL_FLAGS.bold |
        CELL_FLAGS.dim |
        CELL_FLAGS.italic |
        CELL_FLAGS.underline |
        CELL_FLAGS.inverse |
        CELL_FLAGS.strikethrough,
    });

    expect(appearance).toMatchObject({
      color: "var(--terminal-bg)",
      backgroundColor: "var(--terminal-fg)",
      fontWeight: "bold",
      fontStyle: "italic",
      foregroundOpacity: "0.5",
      textDecoration: "underline line-through",
    });
  });

  it("dims only the foreground while preserving an exact true-color background", () => {
    expect(
      resolveCellAppearance({
        char: 65,
        fg: 256,
        fgRgb: 0xddeeff,
        bg: 256,
        bgRgb: 0x123456,
        flags: CELL_FLAGS.dim,
      }),
    ).toEqual({
      color: "rgb(221,238,255)",
      backgroundColor: "rgb(18,52,86)",
      foregroundOpacity: "0.5",
    });
  });

  it("conceals the foreground without concealing its background", () => {
    expect(
      resolveCellAppearance({
        char: 65,
        fg: 4,
        bg: 2,
        flags: CELL_FLAGS.dim | CELL_FLAGS.invisible,
      }),
    ).toEqual({
      color: "var(--terminal-color-4)",
      backgroundColor: "var(--terminal-color-2)",
      foregroundOpacity: "0",
    });
  });
});
