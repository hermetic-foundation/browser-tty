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

/** Copy one live screen row before a semantic scroll displaces it. */
export function cloneScreenRow(
  core: TerminalCore,
  row: number,
): TerminalHistoryRow {
  const cells = Array.from({ length: core.getCols() }, (_, column) =>
    cloneHistoryCell(core.getCell(row, column)),
  );
  let lineLength = cells.length;
  while (lineLength > 0 && isDefaultBlank(cells[lineLength - 1])) {
    lineLength -= 1;
  }
  return { cells: cells.slice(0, lineLength), lineLength };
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

function isDefaultBlank(cell: CellData | undefined): boolean {
  return (
    cell !== undefined &&
    cell.char === 0 &&
    cell.fg === 256 &&
    cell.bg === 256 &&
    cell.flags === 0 &&
    (cell.width ?? 1) === 1 &&
    cell.fgRgb === undefined &&
    cell.bgRgb === undefined
  );
}
