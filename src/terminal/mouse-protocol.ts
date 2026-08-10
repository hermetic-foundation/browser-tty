export interface TerminalCell {
  /** One-based terminal column. */
  readonly column: number;
  /** One-based terminal row. */
  readonly row: number;
}

export interface TerminalGrid {
  readonly cols: number;
  readonly rows: number;
}

export type TerminalMouseButton = 0 | 1 | 2;

export interface MouseModifiers {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
}

export type TerminalMouseReport =
  | {
      readonly kind: "press" | "release" | "move";
      readonly button: TerminalMouseButton;
      readonly cell: TerminalCell;
      readonly modifiers: MouseModifiers;
    }
  | {
      readonly kind: "wheel-up" | "wheel-down";
      readonly cell: TerminalCell;
      readonly modifiers: MouseModifiers;
    };

export type EncodedTerminalInput = string | Uint8Array<ArrayBuffer>;

const LEGACY_MAX_COORDINATE = 223;

function modifiersCode(modifiers: MouseModifiers): number {
  return (
    (modifiers.shiftKey ? 4 : 0) +
    (modifiers.altKey ? 8 : 0) +
    (modifiers.ctrlKey ? 16 : 0)
  );
}

function reportCode(report: TerminalMouseReport, sgr: boolean): number {
  const modifiers = modifiersCode(report.modifiers);
  switch (report.kind) {
    case "press":
      return report.button + modifiers;
    case "release":
      return (sgr ? report.button : 3) + modifiers;
    case "move":
      return 32 + report.button + modifiers;
    case "wheel-up":
      return 64 + modifiers;
    case "wheel-down":
      return 65 + modifiers;
  }
}

function isValidCell(cell: TerminalCell, grid: TerminalGrid): boolean {
  return (
    Number.isInteger(cell.column) &&
    Number.isInteger(cell.row) &&
    Number.isInteger(grid.cols) &&
    Number.isInteger(grid.rows) &&
    grid.cols > 0 &&
    grid.rows > 0 &&
    cell.column >= 1 &&
    cell.column <= grid.cols &&
    cell.row >= 1 &&
    cell.row <= grid.rows
  );
}

/** Encode an xterm mouse report using SGR 1006 or the original raw-byte form. */
export function encodeMouseReport(
  report: TerminalMouseReport,
  sgr: boolean,
  grid: TerminalGrid,
): EncodedTerminalInput | undefined {
  if (!isValidCell(report.cell, grid)) return undefined;

  const code = reportCode(report, sgr);
  if (sgr) {
    const final = report.kind === "release" ? "m" : "M";
    return `\u001b[<${code};${report.cell.column};${report.cell.row}${final}`;
  }

  if (
    report.cell.column > LEGACY_MAX_COORDINATE ||
    report.cell.row > LEGACY_MAX_COORDINATE
  ) {
    return undefined;
  }
  return Uint8Array.of(
    0x1b,
    0x5b,
    0x4d,
    code + 32,
    report.cell.column + 32,
    report.cell.row + 32,
  );
}

export function terminalMouseButton(
  domButton: number,
): TerminalMouseButton | undefined {
  switch (domButton) {
    case 0:
      return 0;
    case 1:
      return 1;
    case 2:
      return 2;
    default:
      return undefined;
  }
}

export function focusReport(focused: boolean): string {
  return focused ? "\u001b[I" : "\u001b[O";
}
