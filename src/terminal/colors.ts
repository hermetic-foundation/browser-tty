import type { CellData } from "@wterm/core";

export const DEFAULT_COLOR = 256;
export const CELL_FLAGS = {
  bold: 0x01,
  dim: 0x02,
  italic: 0x04,
  underline: 0x08,
  blink: 0x10,
  inverse: 0x20,
  invisible: 0x40,
  strikethrough: 0x80,
} as const;

export interface CellAppearance {
  color?: string;
  backgroundColor?: string;
  fontWeight?: "bold";
  fontStyle?: "italic";
  /** Applied to the glyph layer only so the cell background stays opaque. */
  foregroundOpacity?: "0" | "0.5";
  textDecoration?: string;
}

export function packedRgbToCss(packed: number): string {
  const red = (packed >> 16) & 0xff;
  const green = (packed >> 8) & 0xff;
  const blue = packed & 0xff;
  return `rgb(${red},${green},${blue})`;
}

export function indexedColorToCss(index: number): string | undefined {
  if (index === DEFAULT_COLOR) return undefined;
  if (index >= 0 && index < 16) return `var(--terminal-color-${index})`;

  if (index >= 16 && index < 232) {
    const offset = index - 16;
    const channel = (value: number) => (value === 0 ? 0 : value * 40 + 55);
    const red = channel(Math.floor(offset / 36));
    const green = channel(Math.floor(offset / 6) % 6);
    const blue = channel(offset % 6);
    return `rgb(${red},${green},${blue})`;
  }

  if (index >= 232 && index < 256) {
    const level = (index - 232) * 10 + 8;
    return `rgb(${level},${level},${level})`;
  }

  return undefined;
}

function resolveColor(index: number, rgb: number | undefined): string | undefined {
  return rgb === undefined ? indexedColorToCss(index) : packedRgbToCss(rgb);
}

export function resolveCellAppearance(cell: CellData): CellAppearance {
  let foreground = resolveColor(cell.fg, cell.fgRgb);
  let background = resolveColor(cell.bg, cell.bgRgb);

  if ((cell.flags & CELL_FLAGS.inverse) !== 0) {
    [foreground, background] = [
      background ?? "var(--terminal-bg)",
      foreground ?? "var(--terminal-fg)",
    ];
  }

  const decoration: string[] = [];
  if ((cell.flags & CELL_FLAGS.underline) !== 0) decoration.push("underline");
  if ((cell.flags & CELL_FLAGS.strikethrough) !== 0) {
    decoration.push("line-through");
  }

  return {
    ...(foreground === undefined ? {} : { color: foreground }),
    ...(background === undefined ? {} : { backgroundColor: background }),
    ...((cell.flags & CELL_FLAGS.bold) === 0
      ? {}
      : { fontWeight: "bold" as const }),
    ...((cell.flags & CELL_FLAGS.italic) === 0
      ? {}
      : { fontStyle: "italic" as const }),
    ...(decoration.length === 0
      ? {}
      : { textDecoration: decoration.join(" ") }),
    ...((cell.flags & CELL_FLAGS.invisible) !== 0
      ? { foregroundOpacity: "0" as const }
      : (cell.flags & CELL_FLAGS.dim) !== 0
        ? { foregroundOpacity: "0.5" as const }
        : {}),
  };
}

export function appearanceKey(appearance: CellAppearance): string {
  return [
    appearance.color ?? "",
    appearance.backgroundColor ?? "",
    appearance.fontWeight ?? "",
    appearance.fontStyle ?? "",
    appearance.foregroundOpacity ?? "",
    appearance.textDecoration ?? "",
  ].join("\u0000");
}
