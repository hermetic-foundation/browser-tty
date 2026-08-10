export const WHEEL_PIXEL_MODE = 0;
export const WHEEL_LINE_MODE = 1;
export const WHEEL_PAGE_MODE = 2;

export function wheelDeltaInRows(
  deltaY: number,
  deltaMode: number,
  rowHeight: number,
  pageRows: number,
): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;

  if (deltaMode === WHEEL_LINE_MODE) return deltaY;
  if (deltaMode === WHEEL_PAGE_MODE) return deltaY * pageRows;
  if (!Number.isFinite(rowHeight) || rowHeight <= 0) return 0;
  return deltaY / rowHeight;
}

export function clampScrollbackOffset(
  requested: number,
  available: number,
  usingAltScreen: boolean,
): number {
  if (usingAltScreen || !Number.isFinite(requested)) return 0;
  return Math.max(0, Math.min(available, Math.trunc(requested)));
}
