import type { CellData, CursorState, TerminalCore } from "@wterm/core";
import type { TerminalHistoryRow } from "./history-row.js";

export interface TerminalColdHistoryReader {
  readonly count: number;
  getRow(offsetFromNewest: number): TerminalHistoryRow | undefined;
}

export interface TerminalRowSnapshot {
  index: number;
  cells: CellData[];
  fingerprint: string;
  text: string;
}

export interface TerminalSnapshot {
  cols: number;
  rows: number;
  cursor: CursorState;
  usingAltScreen: boolean;
  scrollbackCount: number;
  scrollbackOffset: number;
  viewport: TerminalRowSnapshot[];
}

const BLANK_CELL: Readonly<CellData> = Object.freeze({
  bg: 256,
  char: 0,
  fg: 256,
  flags: 0,
  width: 1,
});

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

/** Include every visual cell field so styled rows cannot be mistaken as equal. */
export function fingerprintCells(cells: readonly CellData[]): string {
  return cells
    .map((cell) =>
      [
        cell.char,
        cell.fg,
        cell.bg,
        cell.flags,
        cell.width ?? 1,
        cell.fgRgb ?? "",
        cell.bgRgb ?? "",
      ].join(":"),
    )
    .join("|");
}

export function snapshotTerminal(
  core: TerminalCore,
  requestedScrollbackOffset = 0,
  coldHistory?: TerminalColdHistoryReader,
  alternateHistory?: TerminalColdHistoryReader,
): TerminalSnapshot {
  const rows = core.getRows();
  const cols = core.getCols();
  const usingAltScreen = core.usingAltScreen();
  const nativeScrollbackCount = usingAltScreen
    ? 0
    : core.getScrollbackCount();
  const activeColdHistory = usingAltScreen ? alternateHistory : coldHistory;
  const scrollbackCount =
    nativeScrollbackCount + (activeColdHistory?.count ?? 0);
  const scrollbackOffset = clampScrollbackOffset(
    requestedScrollbackOffset,
    scrollbackCount,
  );
  const viewport: TerminalRowSnapshot[] = [];

  for (let displayRow = 0; displayRow < rows; displayRow += 1) {
    const logicalRow = scrollbackCount - scrollbackOffset + displayRow;
    const historyOffset =
      logicalRow < scrollbackCount
        ? scrollbackCount - logicalRow - 1
        : undefined;
    const coldRow =
      historyOffset !== undefined && historyOffset >= nativeScrollbackCount
        ? activeColdHistory?.getRow(historyOffset - nativeScrollbackCount)
        : undefined;
    const historyLineLength =
      historyOffset === undefined
        ? undefined
        : historyOffset < nativeScrollbackCount
          ? core.getScrollbackLineLen(historyOffset)
          : coldRow?.lineLength;
    const cells: CellData[] = [];
    let text = "";
    for (let col = 0; col < cols; col += 1) {
      const source =
        historyOffset !== undefined
          ? col < (historyLineLength ?? 0)
            ? historyOffset < nativeScrollbackCount
              ? core.getScrollbackCell(historyOffset, col)
              : (coldRow?.cells[col] ?? BLANK_CELL)
            : BLANK_CELL
          : core.getCell(logicalRow - scrollbackCount, col);
      const cell = cloneCell(source);
      cells.push(cell);
      text += cellToText(cell);
    }
    viewport.push({
      cells,
      fingerprint: fingerprintCells(cells),
      index: displayRow,
      text,
    });
  }

  const cursor = core.getCursor();

  return {
    cols,
    rows,
    cursor: {
      ...cursor,
      visible: cursor.visible && scrollbackOffset === 0,
    },
    usingAltScreen,
    scrollbackCount,
    scrollbackOffset,
    viewport,
  };
}

function clampScrollbackOffset(requested: number, available: number): number {
  if (!Number.isFinite(requested)) return 0;
  return Math.max(0, Math.min(available, Math.trunc(requested)));
}

function cloneCell(source: CellData): CellData {
  return {
    bg: source.bg,
    char: source.char,
    fg: source.fg,
    flags: source.flags,
    ...(source.width === undefined ? {} : { width: source.width }),
    ...(source.fgRgb === undefined ? {} : { fgRgb: source.fgRgb }),
    ...(source.bgRgb === undefined ? {} : { bgRgb: source.bgRgb }),
  };
}
