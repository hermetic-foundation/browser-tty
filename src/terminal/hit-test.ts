import type { VisualRowsState } from "./visual-rows.js";
import type { TerminalCell } from "./mouse-protocol.js";

export interface TerminalBounds {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

export function pointInsideTerminalBounds(
  clientX: number,
  clientY: number,
  bounds: TerminalBounds,
): boolean {
  return (
    Number.isFinite(clientX) &&
    Number.isFinite(clientY) &&
    Number.isFinite(bounds.left) &&
    Number.isFinite(bounds.top) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.width > 0 &&
    bounds.height > 0 &&
    clientX >= bounds.left &&
    clientX < bounds.left + bounds.width &&
    clientY >= bounds.top &&
    clientY < bounds.top + bounds.height
  );
}

export function terminalColumnAtPoint(
  clientX: number,
  bounds: Pick<TerminalBounds, "left" | "width">,
  columns: number,
): number | undefined {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(bounds.left) ||
    !Number.isFinite(bounds.width) ||
    bounds.width <= 0 ||
    !Number.isInteger(columns) ||
    columns <= 0 ||
    clientX < bounds.left ||
    clientX >= bounds.left + bounds.width
  ) {
    return undefined;
  }

  return Math.floor(((clientX - bounds.left) * columns) / bounds.width) + 1;
}

/** Resolve a painted visual-row identity to its current application cell. */
export function terminalCellForVisualRow(
  state: VisualRowsState,
  visualRowId: string,
  column: number,
): TerminalCell | undefined {
  if (!Number.isInteger(column) || column < 1) return undefined;
  const visualRow = state.rows.find((row) => row.id === visualRowId);
  if (visualRow?.slot === null || visualRow === undefined) return undefined;
  return { column, row: visualRow.slot + 1 };
}
