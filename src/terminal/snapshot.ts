import type { CellData, CursorState, TerminalCore } from "@wterm/core";

export interface TerminalRowSnapshot {
  index: number;
  cells: CellData[];
  text: string;
}

export interface TerminalSnapshot {
  cols: number;
  rows: number;
  cursor: CursorState;
  usingAltScreen: boolean;
  scrollbackCount: number;
  viewport: TerminalRowSnapshot[];
}

export function cellToText(cell: CellData): string {
  if (cell.width === 0) return "";
  if (cell.char === 0) return " ";
  if (cell.char < 0 || cell.char > 0x10ffff) return "\ufffd";

  try {
    return String.fromCodePoint(cell.char);
  } catch {
    return "\ufffd";
  }
}

export function snapshotTerminal(core: TerminalCore): TerminalSnapshot {
  const rows = core.getRows();
  const cols = core.getCols();
  const viewport: TerminalRowSnapshot[] = [];

  for (let row = 0; row < rows; row += 1) {
    const cells: CellData[] = [];
    let text = "";
    for (let col = 0; col < cols; col += 1) {
      const source = core.getCell(row, col);
      const cell: CellData = {
        char: source.char,
        fg: source.fg,
        bg: source.bg,
        flags: source.flags,
        ...(source.width === undefined ? {} : { width: source.width }),
        ...(source.fgRgb === undefined ? {} : { fgRgb: source.fgRgb }),
        ...(source.bgRgb === undefined ? {} : { bgRgb: source.bgRgb }),
      };
      cells.push(cell);
      text += cellToText(cell);
    }
    viewport.push({ index: row, cells, text });
  }

  return {
    cols,
    rows,
    cursor: { ...core.getCursor() },
    usingAltScreen: core.usingAltScreen(),
    scrollbackCount: core.getScrollbackCount(),
    viewport,
  };
}
