import type { CellData, TerminalCore } from "@wterm/core";
import { describe, expect, it } from "vitest";
import type { TerminalHistoryRow } from "./history-row.js";
import {
  cellToText,
  fingerprintCells,
  snapshotTerminal,
  type TerminalColdHistoryReader,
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

  it("composes cold and native history across their seam", () => {
    const core = fakeCore(
      ["live 0", "live 1", "live 2"],
      ["hot old", "hot new"],
    );
    const cold = fakeColdHistory(["c-old", "c-new"]);

    const acrossSeam = snapshotTerminal(core, 3, cold);
    expect(acrossSeam.scrollbackCount).toBe(4);
    expect(acrossSeam.viewport.map((row) => row.text.trimEnd())).toEqual([
      "c-new",
      "hot old",
      "hot new",
    ]);
    expect(
      snapshotTerminal(core, 4, cold).viewport.map((row) => row.text.trimEnd()),
    ).toEqual(["c-old", "c-new", "hot old"]);
  });

  it("clamps scrollback offsets against cold and native history together", () => {
    const snapshot = snapshotTerminal(
      fakeCore(["live"], ["hot"]),
      99,
      fakeColdHistory(["c0", "c1"]),
    );

    expect(snapshot.scrollbackCount).toBe(3);
    expect(snapshot.scrollbackOffset).toBe(3);
    expect(snapshot.viewport[0]?.text.trimEnd()).toBe("c0");
  });

  it("preserves cold-row styles and stored line lengths", () => {
    const styled = terminalCell("x", {
      bg: 4,
      bgRgb: 0x22_33_44,
      fg: 3,
      fgRgb: 0xaa_bb_cc,
      flags: 7,
      width: 2,
    });
    const cold: TerminalColdHistoryReader = {
      count: 1,
      getRow: () => ({
        cells: [styled, terminalCell("z", { fg: 5 })],
        lineLength: 1,
      }),
    };

    const row = snapshotTerminal(fakeCore(["live"], []), 1, cold).viewport[0];
    expect(row?.cells[0]).toEqual(styled);
    expect(row?.cells[1]).toEqual({
      bg: 256,
      char: 0,
      fg: 256,
      flags: 0,
      width: 1,
    });
    expect(row?.text).toBe("x   ");
  });

  it("blanks a cold row that has not been loaded", () => {
    const unavailable: TerminalColdHistoryReader = {
      count: 1,
      getRow: () => undefined,
    };

    const row = snapshotTerminal(
      fakeCore(["stale"], []),
      1,
      unavailable,
    ).viewport[0];
    expect(row?.text).toBe("     ");
    expect(row?.cells.every((cell) => cell.char === 0)).toBe(true);
  });

  it("hides the live cursor while viewing history", () => {
    expect(snapshotTerminal(fakeCore(["A", "B"], ["old"]), 1).cursor.visible).toBe(
      false,
    );
  });

  it("composes separate alternate history without exposing primary history", () => {
    const snapshot = snapshotTerminal(
      fakeCore(["alternate 0", "alternate 1"], ["primary"], true),
      1,
      fakeColdHistory(["primary cold"]),
      fakeColdHistory(["alt old"]),
    );

    expect(snapshot.scrollbackOffset).toBe(1);
    expect(snapshot.scrollbackCount).toBe(1);
    expect(snapshot.viewport.map((row) => row.text.trimEnd())).toEqual([
      "alt old",
      "alternate 0",
    ]);
  });

  it("fingerprints cell appearance as well as text", () => {
    const plain = terminalCell("x", { fg: 1 });
    const styled = terminalCell("x", { fg: 2 });

    expect(cellToText(plain)).toBe(cellToText(styled));
    expect(fingerprintCells([plain])).not.toBe(fingerprintCells([styled]));
  });
});

function fakeColdHistory(
  historyOldestFirst: readonly string[],
): TerminalColdHistoryReader {
  const rows: TerminalHistoryRow[] = historyOldestFirst.map((line) => ({
    cells: Array.from(line, (character) => terminalCell(character)),
    lineLength: line.length,
  }));
  return {
    count: rows.length,
    getRow: (offsetFromNewest) => rows.at(-offsetFromNewest - 1),
  };
}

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
