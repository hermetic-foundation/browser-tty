import type { CellData } from "@wterm/core";
import {
  appearanceKey,
  resolveCellAppearance,
  type CellAppearance,
} from "./colors.js";
import { cellToText, type TerminalSnapshot } from "./snapshot.js";

interface CellRun {
  text: string;
  appearance: CellAppearance;
  cursor: boolean;
}

function styleRun(element: HTMLElement, appearance: CellAppearance): void {
  if (appearance.color !== undefined) element.style.color = appearance.color;
  if (appearance.backgroundColor !== undefined) {
    element.style.backgroundColor = appearance.backgroundColor;
  }
  if (appearance.fontWeight !== undefined) {
    element.style.fontWeight = appearance.fontWeight;
  }
  if (appearance.fontStyle !== undefined) {
    element.style.fontStyle = appearance.fontStyle;
  }
  if (appearance.opacity !== undefined) element.style.opacity = appearance.opacity;
  if (appearance.textDecoration !== undefined) {
    element.style.textDecoration = appearance.textDecoration;
  }
  if (appearance.visibility !== undefined) {
    element.style.visibility = appearance.visibility;
  }
}

function makeRuns(
  cells: CellData[],
  cursorColumn: number | undefined,
): CellRun[] {
  const runs: CellRun[] = [];

  cells.forEach((cell, column) => {
    const text = cellToText(cell);
    if (text.length === 0) return;

    const appearance = resolveCellAppearance(cell);
    const cursor = column === cursorColumn;
    const previous = runs.at(-1);
    if (
      previous !== undefined &&
      previous.cursor === cursor &&
      appearanceKey(previous.appearance) === appearanceKey(appearance)
    ) {
      previous.text += text;
      return;
    }
    runs.push({ text, appearance, cursor });
  });

  return runs;
}

export class TerminalRenderer {
  private frame: number | undefined;
  private pending: TerminalSnapshot | undefined;

  public constructor(private readonly rowsElement: HTMLElement) {}

  public schedule(snapshot: TerminalSnapshot): void {
    this.pending = snapshot;
    if (this.frame !== undefined) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      const pending = this.pending;
      this.pending = undefined;
      if (pending !== undefined) this.render(pending);
    });
  }

  public render(snapshot: TerminalSnapshot): void {
    const fragment = document.createDocumentFragment();
    this.rowsElement.style.setProperty("--terminal-cols", String(snapshot.cols));
    this.rowsElement.style.setProperty("--terminal-rows", String(snapshot.rows));

    for (const row of snapshot.viewport) {
      const rowElement = document.createElement("div");
      rowElement.className = "terminal-row";
      rowElement.dataset.row = String(row.index);
      rowElement.setAttribute("role", "presentation");

      const cursorColumn =
        snapshot.cursor.visible && snapshot.cursor.row === row.index
          ? snapshot.cursor.col
          : undefined;
      for (const run of makeRuns(row.cells, cursorColumn)) {
        const span = document.createElement("span");
        if (run.cursor) span.classList.add("terminal-cursor");
        styleRun(span, run.appearance);
        span.textContent = run.text;
        rowElement.append(span);
      }
      fragment.append(rowElement);
    }

    this.rowsElement.replaceChildren(fragment);
  }

  public destroy(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.pending = undefined;
  }
}
