export interface TerminalGeometry {
  cols: number;
  rows: number;
}

// @wterm/core's WASM grid has a hard 256-column limit.
export const MAX_TERMINAL_COLUMNS = 256;

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.max(minimum, Math.min(maximum, value));

export function fitTerminal(
  width: number,
  height: number,
  cellWidth: number,
  cellHeight: number,
): TerminalGeometry {
  const measuredColumns = Math.floor(width / cellWidth);
  const measuredRows = Math.floor(height / cellHeight);
  return {
    cols: clamp(
      Number.isFinite(measuredColumns) ? measuredColumns : 80,
      2,
      MAX_TERMINAL_COLUMNS,
    ),
    rows: clamp(Number.isFinite(measuredRows) ? measuredRows : 24, 2, 200),
  };
}

export function measureTerminal(element: HTMLElement): TerminalGeometry {
  const measure = document.createElement("span");
  measure.className = "terminal-measure";
  measure.textContent = "MMMMMMMMMM";
  element.append(measure);

  const rect = measure.getBoundingClientRect();
  const style = getComputedStyle(element);
  const horizontalPadding =
    Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
  const verticalPadding =
    Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
  const cellWidth = rect.width / 10;
  const cellHeight = rect.height;
  measure.remove();

  return fitTerminal(
    element.clientWidth - horizontalPadding,
    element.clientHeight - verticalPadding,
    cellWidth,
    cellHeight,
  );
}
