import type { CellData, TerminalCore } from "@wterm/core";
import { describe, expect, it } from "vitest";
import {
  cellToText,
  fingerprintCells,
  snapshotTerminal,
} from "./snapshot.js";

describe("terminal cell text", () => {
  it("turns blank cells into layout-preserving spaces", () => {
    expect(cellToText({ char: 0, fg: 256, bg: 256, flags: 0, width: 1 })).toBe(
      " ",
    );
  });

  it("omits wide-character continuation cells", () => {
    expect(
      cellToText({ char: 0, fg: 256, bg: 256, flags: 0, width: 0 }),
    ).toBe("");
    expect(
      cellToText({ char: 0x754c, fg: 256, bg: 256, flags: 0, width: 2 }),
    ).toBe("界");
  });

  it("replaces invalid code points", () => {
    expect(
      cellToText({ char: 0x11_0000, fg: 256, bg: 256, flags: 0, width: 1 }),
    ).toBe("\ufffd");
  });
});

describe("terminal snapshots", () => {
  it("reads the live viewport at scrollback offset zero", () => {
    const snapshot = snapshotTerminal(
      fakeCore(["live 0", "live 1", "live 2"], ["oldest", "newest"]),
    );

    expect(snapshot.viewport.map((row) => row.text.trimEnd())).toEqual([
      "live 0",
      "live 1",
      "live 2",
    ]);
    expect(snapshot.scrollbackOffset).toBe(0);
    expect(snapshot.cursor.visible).toBe(true);
  });

  it("composes history and live rows in chronological display order", () => {
    const core = fakeCore(
      ["live 0", "live 1", "live 2"],
      ["oldest", "newest"],
    );

    expect(
      snapshotTerminal(core, 1).viewport.map((row) => row.text.trimEnd()),
    ).toEqual(["newest", "live 0", "live 1"]);
    expect(
      snapshotTerminal(core, 2).viewport.map((row) => row.text.trimEnd()),
    ).toEqual(["oldest", "newest", "live 0"]);
    expect(snapshotTerminal(core, 99).scrollbackOffset).toBe(2);
  });

  it("hides the live cursor while viewing history", () => {
    expect(snapshotTerminal(fakeCore(["A", "B"], ["old"]), 1).cursor.visible).toBe(
      false,
    );
  });

  it("never exposes primary history in the alternate screen", () => {
    const snapshot = snapshotTerminal(
      fakeCore(["alternate 0", "alternate 1"], ["primary"], true),
      1,
    );

    expect(snapshot.scrollbackOffset).toBe(0);
    expect(snapshot.viewport[0]?.text.trimEnd()).toBe("alternate 0");
  });

  it("fingerprints cell appearance as well as text", () => {
    const plain = terminalCell("x", { fg: 1 });
    const styled = terminalCell("x", { fg: 2 });

    expect(cellToText(plain)).toBe(cellToText(styled));
    expect(fingerprintCells([plain])).not.toBe(fingerprintCells([styled]));
  });
});

function fakeCore(
  viewport: readonly string[],
  historyOldestFirst: readonly string[],
  alternate = false,
): TerminalCore {
  const cols = Math.max(
    2,
    ...viewport.map((line) => line.length),
    ...historyOldestFirst.map((line) => line.length),
  );
  const cellAt = (line: string | undefined, column: number): CellData =>
    terminalCell(line?.[column] ?? " ");

  return {
    bracketedPaste: () => false,
    clearDirty: () => undefined,
    cursorKeysApp: () => false,
    getCell: (row, column) => cellAt(viewport[row], column),
    getCols: () => cols,
    getCursor: () => ({ col: 0, row: 0, visible: true }),
    getResponse: () => null,
    getRows: () => viewport.length,
    getScrollbackCell: (offset, column) =>
      cellAt(historyOldestFirst.at(-offset - 1), column),
    getScrollbackCount: () => historyOldestFirst.length,
    getScrollbackLineLen: (offset) =>
      historyOldestFirst.at(-offset - 1)?.length ?? 0,
    getTitle: () => null,
    getUnhandledSequences: () => [],
    init: () => undefined,
    isDirtyRow: () => false,
    resize: () => undefined,
    usingAltScreen: () => alternate,
    writeRaw: () => undefined,
    writeString: () => undefined,
  };
}

function terminalCell(
  character: string,
  overrides: Partial<CellData> = {},
): CellData {
  return {
    bg: 256,
    char: character.codePointAt(0) ?? 0,
    fg: 256,
    flags: 0,
    width: 1,
    ...overrides,
  };
}
