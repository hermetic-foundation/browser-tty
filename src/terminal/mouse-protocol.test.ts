import { describe, expect, it } from "vitest";
import {
  encodeMouseReport,
  focusReport,
  terminalMouseButton,
  type MouseModifiers,
  type TerminalGrid,
  type TerminalMouseButton,
} from "./mouse-protocol.js";

const grid: TerminalGrid = { cols: 256, rows: 200 };
const none: MouseModifiers = {
  altKey: false,
  ctrlKey: false,
  shiftKey: false,
};

describe("SGR terminal mouse reports", () => {
  it("encodes button-specific presses and releases", () => {
    for (const button of [0, 1, 2] as const) {
      expect(
        encodeMouseReport(
          {
            kind: "press",
            button,
            cell: { column: 5, row: 7 },
            modifiers: none,
          },
          true,
          grid,
        ),
      ).toBe(`\u001b[<${button};5;7M`);
      expect(
        encodeMouseReport(
          {
            kind: "release",
            button,
            cell: { column: 5, row: 7 },
            modifiers: none,
          },
          true,
          grid,
        ),
      ).toBe(`\u001b[<${button};5;7m`);
    }
  });

  it("encodes drag, wheel, and modifier bits", () => {
    const modifiers = { altKey: true, ctrlKey: true, shiftKey: true };
    expect(
      encodeMouseReport(
        {
          kind: "move",
          button: 2,
          cell: { column: 11, row: 8 },
          modifiers,
        },
        true,
        grid,
      ),
    ).toBe("\u001b[<62;11;8M");
    expect(
      encodeMouseReport(
        {
          kind: "wheel-up",
          cell: { column: 11, row: 8 },
          modifiers: none,
        },
        true,
        grid,
      ),
    ).toBe("\u001b[<64;11;8M");
    expect(
      encodeMouseReport(
        {
          kind: "wheel-down",
          cell: { column: 11, row: 8 },
          modifiers: none,
        },
        true,
        grid,
      ),
    ).toBe("\u001b[<65;11;8M");
  });
});

describe("legacy terminal mouse reports", () => {
  const bytes = (
    kind: "press" | "release" | "move",
    button: TerminalMouseButton,
    column: number,
    row: number,
  ) =>
    encodeMouseReport(
      { kind, button, cell: { column, row }, modifiers: none },
      false,
      grid,
    );

  it("uses raw bytes and the anonymous release code", () => {
    expect(bytes("press", 0, 1, 1)).toEqual(
      Uint8Array.of(0x1b, 0x5b, 0x4d, 0x20, 0x21, 0x21),
    );
    expect(bytes("move", 0, 1, 1)).toEqual(
      Uint8Array.of(0x1b, 0x5b, 0x4d, 0x40, 0x21, 0x21),
    );
    expect(bytes("release", 2, 1, 1)).toEqual(
      Uint8Array.of(0x1b, 0x5b, 0x4d, 0x23, 0x21, 0x21),
    );
  });

  it("preserves high coordinate bytes through the legacy maximum", () => {
    expect(bytes("press", 0, 96, 1)).toEqual(
      Uint8Array.of(0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x21),
    );
    expect(bytes("press", 0, 223, 200)).toEqual(
      Uint8Array.of(0x1b, 0x5b, 0x4d, 0x20, 0xff, 0xe8),
    );
    expect(bytes("press", 0, 224, 1)).toBeUndefined();
  });
});

describe("terminal mouse report validation", () => {
  it.each([
    { column: 0, row: 1 },
    { column: 257, row: 1 },
    { column: 1, row: 0 },
    { column: 1, row: 201 },
    { column: 1.5, row: 1 },
    { column: Number.NaN, row: 1 },
  ])("rejects an invalid cell $column,$row", (cell) => {
    expect(
      encodeMouseReport(
        { kind: "press", button: 0, cell, modifiers: none },
        true,
        grid,
      ),
    ).toBeUndefined();
  });

  it("maps only the three terminal buttons", () => {
    expect([0, 1, 2, 3, 4].map(terminalMouseButton)).toEqual([
      0,
      1,
      2,
      undefined,
      undefined,
    ]);
  });

  it("encodes focus transitions", () => {
    expect(focusReport(true)).toBe("\u001b[I");
    expect(focusReport(false)).toBe("\u001b[O");
  });
});
