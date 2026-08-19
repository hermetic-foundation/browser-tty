import type { CellData } from "@wterm/core";
import { clipRowToRegion } from "../animation/index.js";
import {
  appearanceKey,
  resolveCellAppearance,
  type CellAppearance,
} from "./colors.js";
import { SnapshotMailbox } from "./snapshot-mailbox.js";
import { cellToText, type TerminalSnapshot } from "./snapshot.js";
import {
  pointInsideTerminalBounds,
  terminalCellForVisualRow,
  terminalColumnAtPoint,
} from "./hit-test.js";
import type { TerminalCell } from "./mouse-protocol.js";
import {
  advanceVisualRows,
  createVisualRows,
  reconcileVisualRows,
  visualRowsMoving,
  type VisualRow,
  type VisualRowShift,
  type VisualRowsState,
} from "./visual-rows.js";

export interface CellRun {
  text: string;
  appearance: CellAppearance;
  cursor: boolean;
}

export interface LinkedCellRun extends CellRun {
  href?: string;
}

interface LinkRange {
  readonly end: number;
  readonly href: string;
  readonly start: number;
}

export interface TerminalFrameRowSample {
  id: string;
  phase: VisualRow["motion"]["phase"];
  region: { start: number; end: number };
  row: number | null;
  targetY: number;
  text: string;
  velocity: number;
  y: number;
}

export interface TerminalFrameSample {
  rows: TerminalFrameRowSample[];
  scrollbackCount: number;
  scrollbackOffset: number;
  timestamp: number;
  usingAltScreen: boolean;
}

export interface BrowserTtyDebug {
  clear(): void;
  /** Samples are capped so leaving debug mode open cannot grow memory forever. */
  frames: TerminalFrameSample[];
  /** Test-only transport hook, available only when `?debug=1` is explicit. */
  sendRawInput(data: string): void;
}

export interface TerminalSnapshotDescriptor {
  readonly cols: number;
  readonly rows: number;
  readonly usingAltScreen: boolean;
}

interface LazyTerminalPresentation {
  readonly descriptor: TerminalSnapshotDescriptor;
  readonly provideSnapshot: () => TerminalSnapshot;
  readonly reset: boolean;
  readonly shift: VisualRowShift | null;
}

declare global {
  interface Window {
    __browserTtyDebug?: BrowserTtyDebug;
  }
}

const DEBUG_FRAME_LIMIT = 360;
const DEBUG_ROW_SAMPLE_LIMIT = 4_096;
const HTTP_URL_PATTERN = /https?:\/\/[^\s<>"'\u0000-\u001f\u007f]+/giu;
const TRAILING_URL_PUNCTUATION = /[.,;:!?]/u;

function trimUrlEnd(candidate: string): number {
  let end = candidate.length;
  while (end > 0) {
    const trailing = candidate[end - 1];
    if (trailing === undefined) break;
    if (TRAILING_URL_PUNCTUATION.test(trailing)) {
      end -= 1;
      continue;
    }
    const opening =
      trailing === ")"
        ? "("
        : trailing === "]"
          ? "["
          : trailing === "}"
            ? "{"
            : undefined;
    if (opening === undefined) break;
    const value = candidate.slice(0, end);
    const openings = value.split(opening).length - 1;
    const closings = value.split(trailing).length - 1;
    if (closings <= openings) break;
    end -= 1;
  }
  return end;
}

function terminalLinkRanges(text: string): LinkRange[] {
  const ranges: LinkRange[] = [];
  for (const match of text.matchAll(HTTP_URL_PATTERN)) {
    if (match.index === undefined) continue;
    const endOffset = trimUrlEnd(match[0]);
    if (endOffset === 0) continue;
    const href = match[0].slice(0, endOffset);
    try {
      const parsed = new URL(href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    } catch {
      continue;
    }
    ranges.push({ start: match.index, end: match.index + endOffset, href });
  }
  return ranges;
}

/** Split appearance runs at URL boundaries without losing terminal styling. */
export function linkifyRuns(runs: readonly CellRun[]): LinkedCellRun[] {
  const ranges = terminalLinkRanges(runs.map((run) => run.text).join(""));
  if (ranges.length === 0) return [...runs];

  const linked: LinkedCellRun[] = [];
  let absoluteStart = 0;
  for (const run of runs) {
    const absoluteEnd = absoluteStart + run.text.length;
    const boundaries = new Set([absoluteStart, absoluteEnd]);
    for (const range of ranges) {
      if (range.start > absoluteStart && range.start < absoluteEnd) {
        boundaries.add(range.start);
      }
      if (range.end > absoluteStart && range.end < absoluteEnd) {
        boundaries.add(range.end);
      }
    }
    const ordered = [...boundaries].sort((left, right) => left - right);
    for (let index = 0; index < ordered.length - 1; index += 1) {
      const start = ordered[index];
      const end = ordered[index + 1];
      if (start === undefined || end === undefined || start === end) continue;
      const href = ranges.find(
        (range) => start >= range.start && start < range.end,
      )?.href;
      linked.push({
        ...run,
        text: run.text.slice(start - absoluteStart, end - absoluteStart),
        ...(href === undefined ? {} : { href }),
      });
    }
    absoluteStart = absoluteEnd;
  }
  return linked;
}

function styleRun(
  element: HTMLElement,
  glyphElement: HTMLElement,
  appearance: CellAppearance,
): void {
  if (appearance.backgroundColor !== undefined) {
    element.classList.add("terminal-cell-background");
    element.style.backgroundColor = appearance.backgroundColor;
    element.style.setProperty(
      "--terminal-cell-background",
      appearance.backgroundColor,
    );
  }
  if (appearance.color !== undefined) {
    glyphElement.style.color = appearance.color;
  }
  if (appearance.fontWeight !== undefined) {
    glyphElement.style.fontWeight = appearance.fontWeight;
  }
  if (appearance.fontStyle !== undefined) {
    glyphElement.style.fontStyle = appearance.fontStyle;
  }
  if (appearance.foregroundOpacity !== undefined) {
    glyphElement.style.opacity = appearance.foregroundOpacity;
  }
  if (appearance.textDecoration !== undefined) {
    glyphElement.style.textDecoration = appearance.textDecoration;
  }
}

export function makeRuns(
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
  private readonly debug: BrowserTtyDebug | undefined;
  private readonly elements = new Map<string, HTMLElement>();
  private readonly motionKeys = new Map<string, string>();
  private readonly renderKeys = new Map<string, string>();
  private readonly reducedMotionQuery: MediaQueryList | undefined;
  private destroyed = false;
  private frame: number | undefined;
  private lastTimestamp: number | undefined;
  private lazyPending: LazyTerminalPresentation | undefined;
  private needsFullPosition = false;
  private readonly pending = new SnapshotMailbox();
  private rowHeight = 20;
  private snapshot: TerminalSnapshot | undefined;
  private visualRows: VisualRowsState | undefined;

  public constructor(
    private readonly rowsElement: HTMLElement,
    debugSendRawInput?: (data: string) => void,
  ) {
    this.updateDevicePixel();
    this.reducedMotionQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : undefined;
    this.reducedMotionQuery?.addEventListener(
      "change",
      this.onReducedMotionChange,
    );

    if (new URLSearchParams(window.location.search).get("debug") === "1") {
      const frames: TerminalFrameSample[] = [];
      this.debug = {
        clear: () => {
          frames.length = 0;
        },
        frames,
        sendRawInput: (data) => {
          if (debugSendRawInput === undefined) {
            throw new Error("Raw debug input is unavailable");
          }
          debugSendRawInput(data);
        },
      };
      window.__browserTtyDebug = this.debug;
    } else {
      delete window.__browserTtyDebug;
    }
  }

  public getRowHeight(): number {
    return this.rowHeight;
  }

  /** Map a painted, possibly moving visual row to its canonical terminal cell. */
  public hitTestCell(clientX: number, clientY: number): TerminalCell | undefined {
    if (this.destroyed) return undefined;
    this.flushSnapshots();
    if (this.needsFullPosition) this.paint(performance.now());

    const snapshot = this.snapshot;
    const visualRows = this.visualRows;
    if (
      snapshot === undefined ||
      visualRows === undefined ||
      snapshot.scrollbackOffset !== 0
    ) {
      return undefined;
    }

    const bounds = this.rowsElement.getBoundingClientRect();
    if (!pointInsideTerminalBounds(clientX, clientY, bounds)) return undefined;
    const column = terminalColumnAtPoint(clientX, bounds, snapshot.cols);
    if (column === undefined) return undefined;

    const target = this.rowsElement.ownerDocument.elementFromPoint(
      clientX,
      clientY,
    );
    const rowElement = target?.closest<HTMLElement>(".terminal-row");
    if (rowElement?.parentElement !== this.rowsElement) return undefined;

    const visualRowId = rowElement.dataset.visualRow;
    if (
      visualRowId === undefined ||
      this.elements.get(visualRowId) !== rowElement
    ) {
      return undefined;
    }
    return terminalCellForVisualRow(visualRows, visualRowId, column);
  }

  /** Remeasure responsive font metrics and repaint without changing grid state. */
  public remeasure(): boolean {
    if (this.destroyed) return false;
    this.updateDevicePixel();
    const nextRowHeight = measureRowHeight(this.rowsElement);
    if (Math.abs(nextRowHeight - this.rowHeight) < 0.001) return false;

    this.rowHeight = nextRowHeight;
    this.paint(performance.now(), true);
    return true;
  }

  private updateDevicePixel(): void {
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    this.rowsElement.style.setProperty(
      "--terminal-device-pixel",
      `${1 / ratio}px`,
    );
  }

  public schedule(
    snapshot: TerminalSnapshot,
    shift: VisualRowShift | null = null,
    forceReset = false,
  ): void {
    if (this.destroyed) return;
    // Preserve the older update's motion/reset semantics before the newer
    // eager snapshot replaces its content in the same mailbox.
    this.materializeLazyPending();
    this.pending.replace(snapshot, shift, forceReset);
    this.ensureFrame();
  }

  /**
   * Coalesce terminal updates without materializing the full cell grid until
   * the animation frame that will actually consume it.
   */
  public scheduleLatest(
    descriptor: TerminalSnapshotDescriptor,
    provideSnapshot: () => TerminalSnapshot,
    shift: VisualRowShift | null = null,
    forceReset = false,
  ): void {
    if (this.destroyed) return;
    const incoming: LazyTerminalPresentation = {
      descriptor,
      provideSnapshot,
      reset: forceReset,
      shift,
    };
    this.lazyPending =
      this.lazyPending === undefined
        ? incoming
        : coalesceLazyPresentations(this.lazyPending, incoming);
    this.ensureFrame();
  }

  public render(
    snapshot: TerminalSnapshot,
    shift: VisualRowShift | null = null,
    forceReset = false,
  ): void {
    if (this.destroyed) return;
    this.materializeLazyPending();
    this.pending.replace(snapshot, shift, forceReset);
    this.flushSnapshots();
    this.paint(performance.now());
    if (this.isMoving()) this.ensureFrame();
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.lastTimestamp = undefined;
    this.pending.clear();
    this.lazyPending = undefined;
    this.reducedMotionQuery?.removeEventListener(
      "change",
      this.onReducedMotionChange,
    );
    if (window.__browserTtyDebug === this.debug) {
      delete window.__browserTtyDebug;
    }
  }

  private readonly onReducedMotionChange = (): void => {
    if (this.visualRows !== undefined && this.prefersReducedMotion()) {
      this.visualRows = advanceVisualRows(this.visualRows, 0, {
        reducedMotion: true,
      });
      this.paint(performance.now());
    }
    if (this.isMoving()) this.ensureFrame();
  };

  private ensureFrame(): void {
    if (this.frame !== undefined || this.destroyed) return;
    this.frame = requestAnimationFrame(this.onFrame);
  }

  private readonly onFrame = (timestamp: number): void => {
    this.frame = undefined;
    if (this.destroyed) return;

    const deltaSeconds =
      this.lastTimestamp === undefined
        ? 0
        : Math.max(0, (timestamp - this.lastTimestamp) / 1_000);
    this.lastTimestamp = timestamp;

    if (this.visualRows !== undefined && deltaSeconds > 0) {
      this.visualRows = advanceVisualRows(this.visualRows, deltaSeconds, {
        reducedMotion: this.prefersReducedMotion(),
      });
    }
    this.flushSnapshots();
    this.paint(timestamp);

    if (
      this.pending.size > 0 ||
      this.lazyPending !== undefined ||
      this.isMoving()
    ) {
      this.ensureFrame();
    } else {
      this.lastTimestamp = undefined;
    }
  };

  private flushSnapshots(): void {
    this.materializeLazyPending();
    const pending = this.pending.take();
    if (pending !== undefined) {
      this.applySnapshot(pending.snapshot, pending.shift, pending.reset);
    }
  }

  private materializeLazyPending(): void {
    const lazy = this.lazyPending;
    if (lazy === undefined) return;
    this.lazyPending = undefined;
    this.pending.replace(
      lazy.provideSnapshot(),
      lazy.shift,
      lazy.reset,
    );
  }

  private applySnapshot(
    next: TerminalSnapshot,
    shift: VisualRowShift | null,
    forceReset: boolean,
  ): void {
    const previous = this.snapshot;
    const currentRows = this.visualRows;
    const mustReset =
      forceReset ||
      previous === undefined ||
      currentRows === undefined ||
      previous.cols !== next.cols ||
      previous.rows !== next.rows ||
      previous.usingAltScreen !== next.usingAltScreen;

    this.visualRows = mustReset
      ? createVisualRows(next.viewport, currentRows?.nextId)
      : reconcileVisualRows(
          currentRows,
          next.viewport,
          shift,
        );
    this.snapshot = next;
    this.rowHeight = measureRowHeight(this.rowsElement);

    if (this.prefersReducedMotion()) {
      this.visualRows = advanceVisualRows(this.visualRows, 0, {
        reducedMotion: true,
      });
    }
    this.reconcileElements();
  }

  /**
   * Reconcile canonical DOM only when a new terminal snapshot arrives. Moving
   * an existing absolute-positioned row does not require detaching it, so rAF
   * animation frames can be limited to compositor style updates.
   */
  private reconcileElements(): void {
    const state = this.visualRows;
    const snapshot = this.snapshot;
    if (state === undefined || snapshot === undefined) return;

    this.rowsElement.style.setProperty("--terminal-cols", String(snapshot.cols));
    this.rowsElement.style.setProperty("--terminal-rows", String(snapshot.rows));
    this.rowsElement.style.height = `${snapshot.rows * this.rowHeight}px`;
    this.rowsElement.style.width = `${snapshot.cols}ch`;

    this.pruneElements(state);

    // Keep active rows in canonical reading/selection order and hide retained
    // outgoing rows at the end. Move only nodes that are actually out of
    // order; the common upward-scroll path inserts one new edge row and moves
    // one outgoing row instead of detaching the entire viewport.
    const orderedRows = [...state.rows].sort((left, right) => {
      if (left.slot === null) return right.slot === null ? 0 : 1;
      if (right.slot === null) return -1;
      return left.slot - right.slot;
    });
    let nextElement = this.rowsElement.firstElementChild;
    for (const row of orderedRows) {
      const element = this.elementFor(row);
      this.updateRowContent(element, row, snapshot);
      this.updateMotionMetadata(element, row);
      if (element === nextElement) {
        nextElement = nextElement.nextElementSibling;
      } else {
        this.rowsElement.insertBefore(element, nextElement);
      }
    }
    this.needsFullPosition = true;
  }

  private paint(timestamp: number, forceAll = false): void {
    const state = this.visualRows;
    const snapshot = this.snapshot;
    if (state === undefined || snapshot === undefined) return;

    if (this.elements.size !== state.rows.length) this.pruneElements(state);
    forceAll ||= this.needsFullPosition;
    this.needsFullPosition = false;

    for (const row of state.rows) {
      const element = this.elements.get(row.id);
      if (element === undefined) continue;
      this.updateMotionMetadata(element, row);
      const moving =
        row.motion.y !== row.motion.targetY || row.motion.velocity !== 0;
      if (
        forceAll ||
        moving ||
        this.motionKeys.get(row.id) !== motionKey(row, this.rowHeight)
      ) {
        this.positionRow(element, row);
      }
    }
    this.recordFrame(timestamp, state, snapshot);
  }

  private pruneElements(state: VisualRowsState): void {
    const currentIds = new Set(state.rows.map((row) => row.id));
    for (const [id, element] of this.elements) {
      if (currentIds.has(id)) continue;
      element.remove();
      this.elements.delete(id);
      this.motionKeys.delete(id);
      this.renderKeys.delete(id);
    }
  }

  private elementFor(row: VisualRow): HTMLElement {
    const existing = this.elements.get(row.id);
    if (existing !== undefined) return existing;

    const element = document.createElement("div");
    element.className = "terminal-row";
    element.dataset.visualRow = row.id;
    element.setAttribute("role", "presentation");
    element.style.position = "absolute";
    element.style.top = "0";
    element.style.right = "0";
    element.style.left = "0";
    this.elements.set(row.id, element);
    return element;
  }

  private updateRowContent(
    element: HTMLElement,
    row: VisualRow,
    snapshot: TerminalSnapshot,
  ): void {
    const cursorColumn =
      row.slot !== null &&
      snapshot.cursor.visible &&
      snapshot.cursor.row === row.slot
        ? snapshot.cursor.col
        : undefined;
    const renderKey = `${row.row.fingerprint}\u0000${cursorColumn ?? -1}`;

    if (this.renderKeys.get(row.id) !== renderKey) {
      const content = document.createDocumentFragment();
      let activeLink: HTMLAnchorElement | undefined;
      let activeHref: string | undefined;
      for (const run of linkifyRuns(makeRuns(row.row.cells, cursorColumn))) {
        const span = document.createElement("span");
        span.classList.add("terminal-cell-run");
        if (run.cursor) span.classList.add("terminal-cursor");
        const glyph = document.createElement("span");
        glyph.className = "terminal-glyph";
        styleRun(span, glyph, run.appearance);
        glyph.textContent = run.text;
        span.append(glyph);
        if (run.href === undefined) {
          activeLink = undefined;
          activeHref = undefined;
          content.append(span);
          continue;
        }
        if (activeLink === undefined || activeHref !== run.href) {
          activeLink = document.createElement("a");
          activeHref = run.href;
          activeLink.className = "terminal-link";
          activeLink.href = run.href;
          activeLink.target = "_blank";
          activeLink.rel = "noopener noreferrer";
          content.append(activeLink);
        }
        activeLink.append(span);
      }
      element.replaceChildren(content);
      this.renderKeys.set(row.id, renderKey);
    }

    if (row.slot === null) {
      delete element.dataset.row;
      element.setAttribute("aria-hidden", "true");
    } else {
      element.dataset.row = String(row.slot);
      element.removeAttribute("aria-hidden");
    }
  }

  private updateMotionMetadata(element: HTMLElement, row: VisualRow): void {
    setDatasetValue(element, "phase", row.motion.phase);
    setDatasetValue(element, "regionEnd", String(row.motion.region.end));
    setDatasetValue(element, "regionStart", String(row.motion.region.start));
  }

  private positionRow(element: HTMLElement, row: VisualRow): void {
    const pixelY = row.motion.y * this.rowHeight;
    const clip = clipRowToRegion(
      row.motion.y,
      row.motion.region,
      this.rowHeight,
    );

    setStyle(element, "height", `${this.rowHeight}px`);
    setStyle(element, "minHeight", `${this.rowHeight}px`);
    setStyle(
      element,
      "transform",
      `translate3d(0, ${pixelY.toFixed(4)}px, 0)`,
    );
    setStyle(
      element,
      "clipPath",
      clip.insetTop <= 0 && clip.insetBottom <= 0
        ? "none"
        : `inset(${clip.insetTop.toFixed(4)}px 0 ${clip.insetBottom.toFixed(4)}px 0)`,
    );
    setStyle(element, "visibility", clip.visible ? "" : "hidden");
    setStyle(
      element,
      "willChange",
      row.motion.y === row.motion.targetY && row.motion.velocity === 0
        ? "auto"
        : "transform",
    );
    this.motionKeys.set(row.id, motionKey(row, this.rowHeight));
  }

  private recordFrame(
    timestamp: number,
    state: VisualRowsState,
    snapshot: TerminalSnapshot,
  ): void {
    if (this.debug === undefined) return;

    this.debug.frames.push({
      rows: state.rows.map((row) => ({
        id: row.id,
        phase: row.motion.phase,
        region: { ...row.motion.region },
        row: row.slot,
        targetY: row.motion.targetY,
        text: row.row.text,
        velocity: row.motion.velocity,
        y: row.motion.y,
      })),
      scrollbackCount: snapshot.scrollbackCount,
      scrollbackOffset: snapshot.scrollbackOffset,
      timestamp,
      usingAltScreen: snapshot.usingAltScreen,
    });
    const frameLimit = Math.max(
      2,
      Math.min(
        DEBUG_FRAME_LIMIT,
        Math.floor(DEBUG_ROW_SAMPLE_LIMIT / Math.max(1, state.rows.length)),
      ),
    );
    if (this.debug.frames.length > frameLimit) {
      this.debug.frames.splice(
        0,
        this.debug.frames.length - frameLimit,
      );
    }
  }

  private isMoving(): boolean {
    return (
      this.visualRows !== undefined &&
      visualRowsMoving(this.visualRows, {
        reducedMotion: this.prefersReducedMotion(),
      })
    );
  }

  private prefersReducedMotion(): boolean {
    return this.reducedMotionQuery?.matches ?? false;
  }
}

function coalesceLazyPresentations(
  previous: LazyTerminalPresentation,
  next: LazyTerminalPresentation,
): LazyTerminalPresentation {
  if (
    previous.reset ||
    next.reset ||
    previous.descriptor.cols !== next.descriptor.cols ||
    previous.descriptor.rows !== next.descriptor.rows ||
    previous.descriptor.usingAltScreen !== next.descriptor.usingAltScreen
  ) {
    return { ...next, reset: true, shift: null };
  }
  if (next.shift === null) return { ...next, shift: previous.shift };
  if (previous.shift === null) return next;
  if (
    previous.shift.region.start !== next.shift.region.start ||
    previous.shift.region.end !== next.shift.region.end
  ) {
    return { ...next, reset: true, shift: null };
  }

  const deltaRows = previous.shift.deltaRows + next.shift.deltaRows;
  const regionSize = next.shift.region.end - next.shift.region.start;
  if (deltaRows === 0) return { ...next, shift: null };
  if (Math.abs(deltaRows) >= regionSize) {
    return { ...next, reset: true, shift: null };
  }
  return {
    ...next,
    shift: { deltaRows, region: next.shift.region },
  };
}

function motionKey(row: VisualRow, rowHeight: number): string {
  return [
    row.motion.y,
    row.motion.targetY,
    row.motion.velocity,
    rowHeight,
  ].join(":");
}

function setDatasetValue(
  element: HTMLElement,
  key: "phase" | "regionEnd" | "regionStart",
  value: string,
): void {
  if (element.dataset[key] !== value) element.dataset[key] = value;
}

function setStyle(
  element: HTMLElement,
  property:
    | "clipPath"
    | "height"
    | "minHeight"
    | "transform"
    | "visibility"
    | "willChange",
  value: string,
): void {
  if (element.style[property] !== value) element.style[property] = value;
}

function measureRowHeight(rowsElement: HTMLElement): number {
  const style = getComputedStyle(rowsElement);
  const lineHeight = Number.parseFloat(style.lineHeight);
  if (Number.isFinite(lineHeight) && lineHeight > 0) return lineHeight;

  const fontSize = Number.parseFloat(style.fontSize);
  return Number.isFinite(fontSize) && fontSize > 0 ? fontSize * 1.4 : 20;
}
