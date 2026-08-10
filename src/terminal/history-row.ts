import type { CellData, TerminalCore } from "@wterm/core";

/** The patched Wterm build retains this many recent primary-screen rows. */
export const HOT_SCROLLBACK_ROWS = 256;

/** An immutable, full-fidelity row suitable for paging outside the WASM core. */
export interface TerminalHistoryRow {
  readonly cells: readonly CellData[];
  readonly lineLength: number;
}

export function cloneScrollbackRow(
  core: TerminalCore,
  offset: number,
): TerminalHistoryRow {
  const lineLength = core.getScrollbackLineLen(offset);
  return {
    cells: Array.from({ length: lineLength }, (_, column) =>
      cloneHistoryCell(core.getScrollbackCell(offset, column)),
    ),
    lineLength,
  };
}

export function cloneHistoryCell(cell: CellData): CellData {
  return {
    bg: cell.bg,
    char: cell.char,
    fg: cell.fg,
    flags: cell.flags,
    ...(cell.width === undefined ? {} : { width: cell.width }),
    ...(cell.fgRgb === undefined ? {} : { fgRgb: cell.fgRgb }),
    ...(cell.bgRgb === undefined ? {} : { bgRgb: cell.bgRgb }),
  };
}
