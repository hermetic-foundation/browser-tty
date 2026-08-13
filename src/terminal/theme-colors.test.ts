import { describe, expect, it } from "vitest";
import {
  DEFAULT_TERMINAL_BACKGROUND,
  DEFAULT_TERMINAL_FOREGROUND,
  parseCssColor,
  terminalThemeColors,
} from "./theme-colors.js";

describe("parseCssColor", () => {
  it.each([
    ["#0be", 0x00bbee],
    ["#d8dee9", 0xd8dee9],
    ["#d8dee9ff", 0xd8dee9],
    ["rgb(18, 171, 239)", 0x12abef],
    ["rgb(18 171 239 / 75%)", 0x12abef],
    ["rgb(100% 50% 0%)", 0xff8000],
  ])("parses %s", (value, expected) => {
    expect(parseCssColor(value)).toBe(expected);
  });

  it.each(["", "currentColor", "#12", "rgb(256 0 0)"])(
    "rejects %s",
    (value) => {
      expect(parseCssColor(value)).toBeUndefined();
    },
  );
});

describe("terminalThemeColors", () => {
  it("reads the terminal CSS custom properties", () => {
    const values = new Map([
      ["--terminal-fg", "rgb(216, 222, 233)"],
      ["--terminal-bg", "#0b0e14"],
    ]);
    expect(
      terminalThemeColors({
        getPropertyValue: (name) => values.get(name) ?? "",
      }),
    ).toEqual({ foreground: 0xd8dee9, background: 0x0b0e14 });
  });

  it("falls back to the built-in theme for invalid values", () => {
    expect(
      terminalThemeColors({ getPropertyValue: () => "not-a-color" }),
    ).toEqual({
      foreground: DEFAULT_TERMINAL_FOREGROUND,
      background: DEFAULT_TERMINAL_BACKGROUND,
    });
  });
});
