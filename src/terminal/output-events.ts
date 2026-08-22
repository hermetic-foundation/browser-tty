import type { CursorState, TerminalCore } from "@wterm/core";
import { rowRegion, type RowRegion } from "../animation/index.js";
import {
  TerminalOutputSegmenter,
  type CountedScrollCommand,
  type ForwardLineCommand,
  type TerminalOutputHint,
  type TerminalOutputUnit,
} from "./output-segmenter.js";
import {
  cloneScreenRow,
  cloneScrollbackRow,
  type TerminalHistoryRow,
} from "./history-row.js";

export interface TerminalCoreProbe {
  readonly cols: number;
  readonly cursor: CursorState;
  readonly dirtyRows: readonly boolean[];
  readonly rows: number;
  readonly scrollbackCount: number;
  readonly usingAltScreen: boolean;
}

export type TerminalScrollSource =
  | ForwardLineCommand
  | "RI"
  | CountedScrollCommand
  | "autowrap"
  | "coalesced";

export interface TerminalScrollEvent {
  readonly appendedToHistory: boolean;
  /** Logical full-screen history rows, including at ring saturation. */
  readonly historyRowsAppended: number;
  readonly historyCounterDelta: number;
  readonly historyEvidence: "counter" | "semantic" | "none";
  /** Positive moves content up; negative moves content down. */
  readonly deltaRows: number;
  readonly region: RowRegion;
  readonly source: TerminalScrollSource;
}

export interface ProcessedTerminalOutputUnit {
  readonly after: TerminalCoreProbe;
  readonly before: TerminalCoreProbe;
  readonly scroll: TerminalScrollEvent | null;
  readonly unit: TerminalOutputUnit;
}

export const MAX_AGGREGATED_SCROLL_EVENTS = 256;
const SEGMENT_PROCESSING_CHUNK_BYTES = 4 * 1024;

export interface OrderedTerminalOutputHooks {
  /** Called after each core write chunk, suitable for draining core responses. */
  readonly afterCoreChunk?: () => void;
  /** Called in stream order after the core clears its primary scrollback. */
  readonly onHistoryCleared?: () => void;
  /** Receives overwritten native rows in chronological, oldest-first order. */
  readonly onHistoryEvicted?: (rows: readonly TerminalHistoryRow[]) => void;
  /** Receives rows displaced from a full alternate screen, oldest first. */
  readonly onAlternateHistoryAppended?: (
    rows: readonly TerminalHistoryRow[],
  ) => void;
  /** Runs in stream order when the active primary/alternate screen changes. */
  readonly onScreenChanged?: (usingAltScreen: boolean) => void;
  /** Synchronous diagnostic hook; results are not retained by the writer. */
  readonly observeUnit?: (result: ProcessedTerminalOutputUnit) => void;
}

export interface OrderedTerminalOutputBatch {
  /** Ordered and conservatively coalesced presentation shifts. */
  readonly scrollEvents: readonly TerminalScrollEvent[];
  /** True when at least one CSI 3 J cleared primary history in this batch. */
  readonly historyCleared: boolean;
  readonly historyRowsAppended: number;
  /** If true, event variety exceeded the bound and presentation should snap. */
  readonly overflowed: boolean;
  /** Later redraws made an earlier semantic row mapping unsafe to animate. */
  readonly presentationInvalidated: boolean;
  /** True even when an enter/leave pair ends on the original screen. */
  readonly screenTransitioned: boolean;
  readonly unitsProcessed: number;
}

export function captureTerminalCoreProbe(
  core: TerminalCore,
  includeDirtyRows = true,
): TerminalCoreProbe {
  const rows = core.getRows();
  return {
    cols: core.getCols(),
    cursor: { ...core.getCursor() },
    dirtyRows: includeDirtyRows
      ? Array.from({ length: rows }, (_, row) => core.isDirtyRow(row))
      : [],
    rows,
    scrollbackCount: core.getScrollbackCount(),
    usingAltScreen: core.usingAltScreen(),
  };
}

/** Return the one exact half-open dirty interval, rejecting disjoint edits. */
export function contiguousDirtyRegion(
  dirtyRows: readonly boolean[],
): RowRegion | null {
  const start = dirtyRows.findIndex(Boolean);
  if (start < 0) return null;

  let end = start + 1;
  while (end < dirtyRows.length && dirtyRows[end]) end += 1;
  if (dirtyRows.slice(end).some(Boolean)) return null;
  return rowRegion(start, end);
}

/**
 * Derive a scroll only for a scroll-capable semantic unit. Dirty flags are the
 * source of region truth, so equal/repeated/blank rows remain unambiguous.
 */
export function deriveTerminalScrollEvent(
  hint: TerminalOutputHint,
  before: TerminalCoreProbe,
  after: TerminalCoreProbe,
): TerminalScrollEvent | null {
  if (
    before.cols !== after.cols ||
    before.rows !== after.rows ||
    before.usingAltScreen !== after.usingAltScreen
  ) {
    return null;
  }

  const region = contiguousDirtyRegion(after.dirtyRows);
  if (region === null) return null;
  const regionSize = region.end - region.start;
  const candidate = scrollCandidate(hint, before, after, regionSize);
  if (candidate === null) return null;

  const deltaRows =
    Math.sign(candidate.deltaRows) *
    Math.min(Math.abs(candidate.deltaRows), regionSize);
  const historyCounterDelta = Math.max(
    0,
    after.scrollbackCount - before.scrollbackCount,
  );
  const fullScreenUpwardScroll =
    region.start === 0 &&
    region.end === after.rows &&
    deltaRows > 0;
  const canAppendToHistory =
    after.usingAltScreen
      ? fullScreenUpwardScroll
      : region.start === 0 && deltaRows > 0 && candidate.canAppendHistory;
  const semanticHistoryRows = canAppendToHistory
    ? Math.min(deltaRows, regionSize)
    : 0;
  const historyRowsAppended = canAppendToHistory
    ? Math.max(historyCounterDelta, semanticHistoryRows)
    : 0;

  return {
    appendedToHistory: historyRowsAppended > 0,
    deltaRows,
    historyCounterDelta,
    historyEvidence:
      historyRowsAppended === 0
        ? "none"
        : historyCounterDelta === historyRowsAppended
          ? "counter"
          : "semantic",
    historyRowsAppended,
    region,
    source: candidate.source,
  };
}

interface ScrollCandidate {
  readonly canAppendHistory: boolean;
  readonly deltaRows: number;
  readonly source: TerminalScrollSource;
}

function scrollCandidate(
  hint: TerminalOutputHint,
  before: TerminalCoreProbe,
  after: TerminalCoreProbe,
  dirtyRegionSize: number,
): ScrollCandidate | null {
  switch (hint.kind) {
    case "forward-line":
      return { canAppendHistory: true, deltaRows: 1, source: hint.command };
    case "reverse-index":
      return { canAppendHistory: false, deltaRows: -1, source: "RI" };
    case "counted-scroll":
      return countedCandidate(hint.command, hint.count);
    case "print":
      // A printable scalar only dirties one row unless the core wrapped and
      // scrolled. The cursor comparison excludes ordinary wraps to the next row.
      return (dirtyRegionSize > 1 ||
        after.scrollbackCount > before.scrollbackCount) &&
        before.cursor.col === before.cols - 1 &&
        after.cursor.row <= before.cursor.row
        ? { canAppendHistory: true, deltaRows: 1, source: "autowrap" }
        : null;
    case "autowrap-mode":
    case "clear-scrollback":
    case "other":
      return null;
  }
}

function countedCandidate(
  command: CountedScrollCommand,
  count: number,
): ScrollCandidate {
  switch (command) {
    case "SU":
      return { canAppendHistory: true, deltaRows: count, source: command };
    case "SD":
      return { canAppendHistory: false, deltaRows: -count, source: command };
    case "IL":
      return { canAppendHistory: false, deltaRows: -count, source: command };
    case "DL":
      return { canAppendHistory: false, deltaRows: count, source: command };
  }
}

/**
 * Integration helper that preserves segmenter state and processes every unit
 * against its own clean dirty-row window. Consumers should render from the
 * returned ordered results rather than relying on the core's final dirty flags.
 */
export class OrderedTerminalOutput {
  readonly #segmenter = new TerminalOutputSegmenter();
  readonly #encoder = new TextEncoder();
  #cachedScroll: CachedScroll | undefined;

  public constructor(private readonly core: TerminalCore) {}

  public push(
    data: Uint8Array | string,
    hooks: OrderedTerminalOutputHooks = {},
  ): OrderedTerminalOutputBatch {
    const input = typeof data === "string" ? this.#encoder.encode(data) : data;
    const aggregate = new OutputBatchAccumulator();

    for (
      let offset = 0;
      offset < input.length;
      offset += SEGMENT_PROCESSING_CHUNK_BYTES
    ) {
      const end = Math.min(input.length, offset + SEGMENT_PROCESSING_CHUNK_BYTES);
      const chunk = input.subarray(offset, end);
      this.process(
        hooks.observeUnit === undefined
          ? this.#segmenter.pushRuns(chunk)
          : this.#segmenter.push(chunk),
        hooks,
        aggregate,
      );
    }
    return aggregate.result();
  }

  public finish(
    hooks: OrderedTerminalOutputHooks = {},
  ): OrderedTerminalOutputBatch {
    const aggregate = new OutputBatchAccumulator();
    this.process(this.#segmenter.finish(), hooks, aggregate);
    return aggregate.result();
  }

  private process(
    units: readonly TerminalOutputUnit[],
    hooks: OrderedTerminalOutputHooks,
    aggregate: OutputBatchAccumulator,
  ): void {
    for (let index = 0; index < units.length; index += 1) {
      const unit = units[index];
      if (unit === undefined) continue;

      if (hooks.observeUnit === undefined) {
        if (this.writeCachedScroll(unit, hooks, aggregate)) {
          continue;
        }
        if (this.writePrintableRun(unit, hooks, aggregate)) {
          continue;
        }
        const printableUnits = this.writeSafePrintableRun(
          units,
          index,
          hooks,
          aggregate,
        );
        if (printableUnits > 0) {
          index += printableUnits - 1;
          continue;
        }
        if (isProbeFreeControl(unit)) {
          this.core.clearDirty();
          this.core.writeRaw(unit.bytes, hooks.afterCoreChunk);
          aggregate.addUnits(1);
          continue;
        }
      }

      this.writeProbedUnit(unit, hooks, aggregate);
    }
  }

  /**
   * Repeated line feeds and bottom-edge autowraps are hot paths for bulk
   * terminal output. The first one discovers the exact dirty region; later
   * ones reuse it while dimensions, screen, and cursor remain identical.
   * Any escape sequence that could change margins or cursor state invalidates
   * the cache before it can be reused.
   */
  private writeCachedScroll(
    unit: TerminalOutputUnit,
    hooks: OrderedTerminalOutputHooks,
    aggregate: OutputBatchAccumulator,
  ): boolean {
    const cached = this.#cachedScroll;
    const source = cachedScrollSource(unit);
    if (
      cached === undefined ||
      source === undefined ||
      cached.hintKind !== unit.hint.kind ||
      (unit.scalarCount ?? 1) !== 1
    ) {
      return false;
    }

    const before = captureTerminalCoreProbe(this.core, false);
    if (!matchesCachedScrollProbe(before, cached, "before")) {
      this.#cachedScroll = undefined;
      return false;
    }

    const primaryEvictionCandidates = captureHistoryEvictionCandidates(
      this.core,
      before,
      unit.hint,
      hooks,
    );
    const alternateCandidates = captureAlternateHistoryCandidates(
      this.core,
      before,
      unit.hint,
      hooks,
    );
    this.core.clearDirty();
    this.core.writeRaw(unit.bytes, hooks.afterCoreChunk);
    const after = captureTerminalCoreProbe(this.core, false);
    if (!matchesCachedScrollProbe(after, cached, "after")) {
      this.#cachedScroll = undefined;
      // The bytes have already been written, but the core's dirty flags are
      // still intact. Fall back to one full probe so history anchoring remains
      // exact even when a margin or cursor assumption changed unexpectedly.
      const probedAfter = captureTerminalCoreProbe(this.core);
      const result: ProcessedTerminalOutputUnit = {
        after: probedAfter,
        before,
        scroll: deriveTerminalScrollEvent(unit.hint, before, probedAfter),
        unit,
      };
      emitHistoryEvictions(
        hooks,
        primaryEvictionCandidates,
        result.scroll,
        before.usingAltScreen,
      );
      emitAlternateHistory(
        hooks,
        alternateCandidates,
        result.before,
        result.after,
        result.scroll,
      );
      aggregate.add(result);
      this.updateScrollCache(result);
      if (result.scroll === null) aggregate.invalidatePresentation();
      return true;
    }

    const historyCounterDelta = Math.max(
      0,
      after.scrollbackCount - before.scrollbackCount,
    );
    const didAppendHistory =
      cached.region.start === 0 && cached.region.end === after.rows;
    const historyRowsAppended = didAppendHistory
      ? Math.max(historyCounterDelta, 1)
      : 0;
    const event: TerminalScrollEvent = {
      appendedToHistory: historyRowsAppended > 0,
      deltaRows: 1,
      historyCounterDelta,
      historyEvidence:
        historyRowsAppended === 0
          ? "none"
          : historyCounterDelta === historyRowsAppended
            ? "counter"
            : "semantic",
      historyRowsAppended,
      region: cached.region,
      source,
    };
    emitHistoryEvictions(
      hooks,
      primaryEvictionCandidates,
      event,
      before.usingAltScreen,
    );
    emitAlternateHistory(hooks, alternateCandidates, before, after, event);
    aggregate.addScroll(event);
    return true;
  }

  private updateScrollCache(result: ProcessedTerminalOutputUnit): void {
    if (
      result.scroll !== null &&
      result.scroll.deltaRows === 1 &&
      (result.unit.hint.kind === "forward-line" ||
        result.scroll.source === "autowrap")
    ) {
      this.#cachedScroll = {
        afterCol: result.after.cursor.col,
        afterRow: result.after.cursor.row,
        beforeCol: result.before.cursor.col,
        beforeRow: result.before.cursor.row,
        cols: result.after.cols,
        hintKind:
          result.unit.hint.kind === "forward-line"
            ? "forward-line"
            : "print",
        region: result.scroll.region,
        rows: result.after.rows,
        usingAltScreen: result.after.usingAltScreen,
      };
      return;
    }

    if (!preservesScrollContext(result.unit)) {
      this.#cachedScroll = undefined;
    }
  }

  private writeProbedUnit(
    unit: TerminalOutputUnit,
    hooks: OrderedTerminalOutputHooks,
    aggregate: OutputBatchAccumulator,
  ): void {
    this.core.clearDirty();
    const before = captureTerminalCoreProbe(this.core, false);
    const evictionCandidates = captureHistoryEvictionCandidates(
      this.core,
      before,
      unit.hint,
      hooks,
    );
    const alternateCandidates = captureAlternateHistoryCandidates(
      this.core,
      before,
      unit.hint,
      hooks,
    );
    this.core.writeRaw(unit.bytes, hooks.afterCoreChunk);
    const after = captureTerminalCoreProbe(this.core);
    const result: ProcessedTerminalOutputUnit = {
      after,
      before,
      scroll: deriveTerminalScrollEvent(unit.hint, before, after),
      unit,
    };
    emitHistoryEvictions(
      hooks,
      evictionCandidates,
      result.scroll,
      before.usingAltScreen,
    );
    emitAlternateHistory(
      hooks,
      alternateCandidates,
      result.before,
      result.after,
      result.scroll,
    );
    if (before.usingAltScreen !== after.usingAltScreen) {
      hooks.onScreenChanged?.(after.usingAltScreen);
    }
    if (unit.hint.kind === "clear-scrollback") {
      hooks.onHistoryCleared?.();
      aggregate.markHistoryCleared();
    }
    hooks.observeUnit?.(result);
    aggregate.add(result);
    this.updateScrollCache(result);
  }

  /** Write a coalesced print run in wrap-safe spans and probe only boundaries. */
  private writePrintableRun(
    unit: TerminalOutputUnit,
    hooks: OrderedTerminalOutputHooks,
    aggregate: OutputBatchAccumulator,
  ): boolean {
    if (unit.hint.kind !== "print" || unit.scalarCount === undefined) {
      return false;
    }

    let offset = 0;
    while (offset < unit.bytes.length) {
      const cursor = this.core.getCursor();
      const remainingColumns = this.core.getCols() - cursor.col;
      let safeEnd = offset;
      let safeScalars = 0;
      let usedColumns = 0;

      if (cursor.col < this.core.getCols() - 1) {
        while (safeEnd < unit.bytes.length) {
          const scalarEnd = nextScalarEnd(unit.bytes, safeEnd);
          const width = maximumScalarWidth(unit.bytes, safeEnd, scalarEnd);
          if (usedColumns + width > remainingColumns) break;
          usedColumns += width;
          safeEnd = scalarEnd;
          safeScalars += 1;
        }
      }

      if (safeScalars > 0) {
        this.core.clearDirty();
        this.core.writeRaw(
          unit.bytes.subarray(offset, safeEnd),
          hooks.afterCoreChunk,
        );
        aggregate.addUnits(safeScalars);
        aggregate.addDirtyRegion(rowRegion(cursor.row, cursor.row + 1));
        offset = safeEnd;
        continue;
      }

      const scalarEnd = nextScalarEnd(unit.bytes, offset);
      const scalar: TerminalOutputUnit = {
        bytes: unit.bytes.subarray(offset, scalarEnd),
        hint: unit.hint,
        scalarCount: 1,
      };
      if (!this.writeCachedScroll(scalar, hooks, aggregate)) {
        this.writeProbedUnit(scalar, hooks, aggregate);
      }
      offset = scalarEnd;
    }
    return true;
  }

  /**
   * Write consecutive scalars only while their worst-case cell widths cannot
   * reach an autowrap boundary. Ambiguous final-column writes stay on the
   * probed path so a pending wrap remains observable.
   */
  private writeSafePrintableRun(
    units: readonly TerminalOutputUnit[],
    start: number,
    hooks: OrderedTerminalOutputHooks,
    aggregate: OutputBatchAccumulator,
  ): number {
    if (units[start]?.hint.kind !== "print") return 0;

    const cursor = this.core.getCursor();
    const cols = this.core.getCols();
    if (cursor.col >= cols - 1) return 0;

    let remainingColumns = cols - cursor.col;
    let end = start;
    let byteLength = 0;
    while (end < units.length) {
      const unit = units[end];
      if (unit === undefined || unit.hint.kind !== "print") break;
      const width = maximumPrintableWidth(unit.bytes);
      if (width > remainingColumns) break;
      remainingColumns -= width;
      byteLength += unit.bytes.length;
      end += 1;
    }
    if (end === start) return 0;

    const bytes =
      end === start + 1
        ? (units[start]?.bytes ?? new Uint8Array())
        : joinUnitBytes(units, start, end, byteLength);
    this.core.clearDirty();
    this.core.writeRaw(bytes, hooks.afterCoreChunk);
    aggregate.addUnits(end - start);
    aggregate.addDirtyRegion(rowRegion(cursor.row, cursor.row + 1));
    return end - start;
  }
}

interface CachedScroll {
  readonly afterCol: number;
  readonly afterRow: number;
  readonly beforeCol: number;
  readonly beforeRow: number;
  readonly cols: number;
  readonly hintKind: "forward-line" | "print";
  readonly region: RowRegion;
  readonly rows: number;
  readonly usingAltScreen: boolean;
}

function matchesCachedScrollProbe(
  probe: TerminalCoreProbe,
  cached: CachedScroll,
  phase: "before" | "after",
): boolean {
  return (
    probe.cols === cached.cols &&
    probe.rows === cached.rows &&
    probe.usingAltScreen === cached.usingAltScreen &&
    probe.cursor.row ===
      (phase === "before" ? cached.beforeRow : cached.afterRow) &&
    probe.cursor.col ===
      (phase === "before" ? cached.beforeCol : cached.afterCol)
  );
}

class OutputBatchAccumulator {
  readonly #events: TerminalScrollEvent[] = [];
  readonly #dirtyRowsSinceScroll = new Set<number>();
  #allowedIncomingRegion: RowRegion | undefined;
  #historyCleared = false;
  #historyRowsAppended = 0;
  #overflowed = false;
  #presentationInvalidated = false;
  #screenTransitioned = false;
  #unitsProcessed = 0;

  addUnits(count: number): void {
    this.#unitsProcessed += count;
  }

  addDirtyRegion(region: RowRegion): void {
    for (let row = region.start; row < region.end; row += 1) {
      this.#dirtyRowsSinceScroll.add(row);
      if (
        this.#allowedIncomingRegion !== undefined &&
        (row < this.#allowedIncomingRegion.start ||
          row >= this.#allowedIncomingRegion.end)
      ) {
        this.#presentationInvalidated = true;
      }
    }
    if (
      this.#allowedIncomingRegion === undefined &&
      this.#dirtyRowsSinceScroll.size > 1
    ) {
      this.#presentationInvalidated = true;
    }
  }

  invalidatePresentation(): void {
    this.#presentationInvalidated = true;
  }

  markHistoryCleared(): void {
    this.#historyCleared = true;
  }

  add(result: ProcessedTerminalOutputUnit): void {
    this.addUnits(1);
    this.#screenTransitioned ||=
      result.before.usingAltScreen !== result.after.usingAltScreen;
    const event = result.scroll;
    if (event !== null) {
      this.addScroll(event, false);
      return;
    }
    result.after.dirtyRows.forEach((dirty, row) => {
      if (dirty) this.addDirtyRegion(rowRegion(row, row + 1));
    });
  }

  addScroll(event: TerminalScrollEvent, countUnit = true): void {
    if (countUnit) this.addUnits(1);
    if (this.#dirtyRowsSinceScroll.size > 1) {
      this.#presentationInvalidated = true;
    }
    this.#dirtyRowsSinceScroll.clear();
    this.#allowedIncomingRegion = incomingRegion(event);
    this.#historyRowsAppended += event.historyRowsAppended;

    const previous = this.#events.at(-1);
    if (previous && canCoalesce(previous, event)) {
      this.#events[this.#events.length - 1] = coalesce(previous, event);
      return;
    }
    if (this.#events.length >= MAX_AGGREGATED_SCROLL_EVENTS) {
      this.#overflowed = true;
      return;
    }
    this.#events.push(event);
  }

  result(): OrderedTerminalOutputBatch {
    return {
      historyCleared: this.#historyCleared,
      historyRowsAppended: this.#historyRowsAppended,
      overflowed: this.#overflowed,
      presentationInvalidated: this.#presentationInvalidated,
      screenTransitioned: this.#screenTransitioned,
      scrollEvents: this.#events,
      unitsProcessed: this.#unitsProcessed,
    };
  }
}

function incomingRegion(event: TerminalScrollEvent): RowRegion {
  return event.deltaRows > 0
    ? rowRegion(event.region.end - event.deltaRows, event.region.end)
    : rowRegion(event.region.start, event.region.start - event.deltaRows);
}

function captureHistoryEvictionCandidates(
  core: TerminalCore,
  before: TerminalCoreProbe,
  hint: TerminalOutputHint,
  hooks: OrderedTerminalOutputHooks,
): readonly TerminalHistoryRow[] {
  if (hooks.onHistoryEvicted === undefined || before.usingAltScreen) return [];

  const maximumRows = maximumHistoryRowsAppended(hint, before.rows);
  const candidateCount = Math.min(maximumRows, before.scrollbackCount);
  return Array.from({ length: candidateCount }, (_, index) =>
    cloneScrollbackRow(core, before.scrollbackCount - 1 - index),
  );
}

function captureAlternateHistoryCandidates(
  core: TerminalCore,
  before: TerminalCoreProbe,
  hint: TerminalOutputHint,
  hooks: OrderedTerminalOutputHooks,
): readonly TerminalHistoryRow[] {
  if (
    hooks.onAlternateHistoryAppended === undefined ||
    !before.usingAltScreen
  ) {
    return [];
  }

  const candidateCount = Math.min(
    maximumRowsDisplacedUp(hint, before.rows),
    before.rows,
  );
  return Array.from({ length: candidateCount }, (_, row) =>
    cloneScreenRow(core, row),
  );
}

function maximumHistoryRowsAppended(
  hint: TerminalOutputHint,
  terminalRows: number,
): number {
  switch (hint.kind) {
    case "forward-line":
    case "print":
      return 1;
    case "counted-scroll":
      return hint.command === "SU" ? Math.min(hint.count, terminalRows) : 0;
    case "autowrap-mode":
    case "clear-scrollback":
    case "other":
    case "reverse-index":
      return 0;
  }
}

function maximumRowsDisplacedUp(
  hint: TerminalOutputHint,
  terminalRows: number,
): number {
  switch (hint.kind) {
    case "forward-line":
    case "print":
      return 1;
    case "counted-scroll":
      return hint.command === "SU" || hint.command === "DL"
        ? Math.min(hint.count, terminalRows)
        : 0;
    case "autowrap-mode":
    case "clear-scrollback":
    case "other":
    case "reverse-index":
      return 0;
  }
}

function emitAlternateHistory(
  hooks: OrderedTerminalOutputHooks,
  candidates: readonly TerminalHistoryRow[],
  before: TerminalCoreProbe,
  after: TerminalCoreProbe,
  event: TerminalScrollEvent | null,
): void {
  if (
    !before.usingAltScreen ||
    !after.usingAltScreen ||
    event === null ||
    event.deltaRows <= 0 ||
    event.region.start !== 0 ||
    event.region.end !== after.rows
  ) {
    return;
  }
  hooks.onAlternateHistoryAppended?.(
    candidates.slice(0, event.deltaRows),
  );
}

function emitHistoryEvictions(
  hooks: OrderedTerminalOutputHooks,
  candidates: readonly TerminalHistoryRow[],
  event: TerminalScrollEvent | null,
  usingAltScreen: boolean,
): void {
  const callback = hooks.onHistoryEvicted;
  if (callback === undefined || event === null || usingAltScreen) return;

  const count = Math.max(
    0,
    event.historyRowsAppended - event.historyCounterDelta,
  );
  if (count === 0) return;
  if (count > candidates.length) {
    throw new Error(
      `terminal core evicted ${count} history rows after exposing only ${candidates.length}`,
    );
  }
  callback(candidates.slice(0, count));
}

function isProbeFreeControl(unit: TerminalOutputUnit): boolean {
  return (
    unit.hint.kind === "autowrap-mode" ||
    (unit.hint.kind === "other" && unit.bytes.length === 1)
  );
}

function preservesScrollContext(unit: TerminalOutputUnit): boolean {
  return unit.hint.kind === "print" || isProbeFreeControl(unit);
}

function cachedScrollSource(
  unit: TerminalOutputUnit,
): ForwardLineCommand | "autowrap" | undefined {
  if (unit.hint.kind === "forward-line") return unit.hint.command;
  return unit.hint.kind === "print" ? "autowrap" : undefined;
}

function nextScalarEnd(bytes: Uint8Array, start: number): number {
  const first = bytes[start] ?? 0;
  const length =
    first >= 0xc2 && first <= 0xdf
      ? 2
      : first >= 0xe0 && first <= 0xef
        ? 3
        : first >= 0xf0 && first <= 0xf4
          ? 4
          : 1;
  return Math.min(bytes.length, start + length);
}

function maximumScalarWidth(
  bytes: Uint8Array,
  start: number,
  end: number,
): 1 | 2 {
  return end === start + 1 && (bytes[start] ?? 0) < 0x80 ? 1 : 2;
}

function maximumPrintableWidth(bytes: Uint8Array): 1 | 2 {
  return bytes.length === 1 && (bytes[0] ?? 0) < 0x80 ? 1 : 2;
}

function joinUnitBytes(
  units: readonly TerminalOutputUnit[],
  start: number,
  end: number,
  byteLength: number,
): Uint8Array {
  const joined = new Uint8Array(byteLength);
  let offset = 0;
  for (let index = start; index < end; index += 1) {
    const bytes = units[index]?.bytes;
    if (bytes === undefined) continue;
    joined.set(bytes, offset);
    offset += bytes.length;
  }
  return joined;
}

function canCoalesce(
  left: TerminalScrollEvent,
  right: TerminalScrollEvent,
): boolean {
  return (
    left.region.start === right.region.start &&
    left.region.end === right.region.end &&
    Math.sign(left.deltaRows) === Math.sign(right.deltaRows)
  );
}

function coalesce(
  left: TerminalScrollEvent,
  right: TerminalScrollEvent,
): TerminalScrollEvent {
  const historyRowsAppended =
    left.historyRowsAppended + right.historyRowsAppended;
  const historyCounterDelta =
    left.historyCounterDelta + right.historyCounterDelta;
  const regionSize = left.region.end - left.region.start;
  const combinedDelta = left.deltaRows + right.deltaRows;
  return {
    appendedToHistory: historyRowsAppended > 0,
    deltaRows:
      Math.sign(combinedDelta) * Math.min(Math.abs(combinedDelta), regionSize),
    historyCounterDelta,
    historyEvidence:
      historyRowsAppended === 0
        ? "none"
        : left.historyEvidence === "semantic" ||
            right.historyEvidence === "semantic"
          ? "semantic"
          : "counter",
    historyRowsAppended,
    region: left.region,
    source: left.source === right.source ? left.source : "coalesced",
  };
}
