import {
  createRowMotion,
  isSpringSettled,
  retargetRow,
  rowRegion,
  stepRow,
  type RowMotion,
  type RowRegion,
  type SpringOverrides,
} from "../animation/index.js";
import type { TerminalRowSnapshot } from "./snapshot.js";

export interface VisualRow {
  readonly id: string;
  readonly motion: RowMotion;
  readonly row: TerminalRowSnapshot;
  /** The current canonical viewport slot, or null for a retained outgoing row. */
  readonly slot: number | null;
}

export interface VisualRowsState {
  readonly nextId: number;
  readonly rows: readonly VisualRow[];
  readonly slots: readonly string[];
}

export interface VisualRowShift {
  readonly deltaRows: number;
  readonly region: RowRegion;
}

export function createVisualRows(
  rows: readonly TerminalRowSnapshot[],
  nextId = 0,
): VisualRowsState {
  const region = rowRegion(0, rows.length);
  const visualRows: VisualRow[] = [];
  const slots: string[] = [];
  let idCounter = nextId;

  for (const row of rows) {
    const id = `visual-row-${idCounter}`;
    idCounter += 1;
    visualRows.push({
      id,
      motion: createRowMotion(id, row.index, region),
      row,
      slot: row.index,
    });
    slots[row.index] = id;
  }

  return { nextId: idCounter, rows: visualRows, slots };
}

export function reconcileVisualRows(
  state: VisualRowsState,
  rows: readonly TerminalRowSnapshot[],
  shift: VisualRowShift | null,
): VisualRowsState {
  if (rows.length !== state.slots.length) {
    return createVisualRows(rows, state.nextId);
  }
  if (shift === null || shift.deltaRows === 0) {
    return reconcileWithoutShift(state, rows);
  }

  const { deltaRows, region } = shift;
  const regionSize = region.end - region.start;
  if (
    !Number.isInteger(deltaRows) ||
    Math.abs(deltaRows) > regionSize ||
    region.end > rows.length
  ) {
    return createVisualRows(rows, state.nextId);
  }

  const byId = new Map(state.rows.map((row) => [row.id, row]));
  const active: VisualRow[] = [];
  const newSlots = [...state.slots];
  const retainedSourceIds = new Set<string>();
  let nextId = state.nextId;

  for (let index = 0; index < rows.length; index += 1) {
    if (index >= region.start && index < region.end) continue;
    const current = rowAtSlot(state, byId, index);
    active.push(updateActiveRow(current, requireRow(rows, index), index));
  }

  const afterStart = region.start + Math.max(-deltaRows, 0);
  const afterEnd = region.end - Math.max(deltaRows, 0);
  for (let index = afterStart; index < afterEnd; index += 1) {
    const sourceIndex = index + deltaRows;
    const current = rowAtSlot(state, byId, sourceIndex);
    retainedSourceIds.add(current.id);
    const updated: VisualRow = {
      ...current,
      motion: retargetRow(current.motion, index, {
        phase: current.motion.phase === "entering" ? "entering" : "present",
        region,
      }),
      row: requireRow(rows, index),
      slot: index,
    };
    active.push(updated);
    newSlots[index] = current.id;
  }

  const incomingStart = deltaRows > 0 ? region.end - deltaRows : region.start;
  const incomingEnd = deltaRows > 0 ? region.end : region.start - deltaRows;
  for (let index = incomingStart; index < incomingEnd; index += 1) {
    const id = `visual-row-${nextId}`;
    nextId += 1;
    const initial = createRowMotion(id, index + deltaRows, region, "entering");
    active.push({
      id,
      motion: retargetRow(initial, index),
      row: requireRow(rows, index),
      slot: index,
    });
    newSlots[index] = id;
  }

  const outgoing: VisualRow[] = [];
  for (let sourceIndex = region.start; sourceIndex < region.end; sourceIndex += 1) {
    const current = rowAtSlot(state, byId, sourceIndex);
    if (retainedSourceIds.has(current.id)) continue;
    outgoing.push({
      ...current,
      motion: retargetRow(current.motion, sourceIndex - deltaRows, {
        phase: "exiting",
        region,
      }),
      slot: null,
    });
  }

  const alreadyExiting = state.rows
    .filter((row) => row.slot === null)
    .map((row) => continueExitThroughShift(row, shift));
  const retainedExiting = capExitingRows(
    [...alreadyExiting, ...outgoing],
    rows.length,
  );
  active.sort((left, right) => (left.slot ?? 0) - (right.slot ?? 0));

  return {
    nextId,
    rows: [...retainedExiting, ...active],
    slots: newSlots,
  };
}

export function advanceVisualRows(
  state: VisualRowsState,
  deltaSeconds: number,
  options: SpringOverrides = {},
): VisualRowsState {
  const rows: VisualRow[] = [];

  for (const row of state.rows) {
    let motion = stepRow(row.motion, deltaSeconds, options);
    const settled = isSpringSettled(
      {
        position: motion.y,
        target: motion.targetY,
        velocity: motion.velocity,
      },
      options,
    );

    if (row.slot === null && settled) continue;
    if (motion.phase === "entering" && settled) {
      motion = retargetRow(motion, motion.targetY, { phase: "present" });
    }
    rows.push({ ...row, motion });
  }

  return { ...state, rows };
}

export function visualRowsMoving(
  state: VisualRowsState,
  options: SpringOverrides = {},
): boolean {
  return state.rows.some(
    ({ motion }) =>
      !isSpringSettled(
        {
          position: motion.y,
          target: motion.targetY,
          velocity: motion.velocity,
        },
        options,
      ),
  );
}

function reconcileWithoutShift(
  state: VisualRowsState,
  rows: readonly TerminalRowSnapshot[],
): VisualRowsState {
  const byId = new Map(state.rows.map((row) => [row.id, row]));
  const active: VisualRow[] = [];

  for (let index = 0; index < rows.length; index += 1) {
    const current = rowAtSlot(state, byId, index);
    active.push(updateActiveRow(current, requireRow(rows, index), index));
  }

  return {
    ...state,
    rows: [
      ...capExitingRows(
        state.rows.filter((row) => row.slot === null),
        rows.length,
      ),
      ...active,
    ],
  };
}

/**
 * A row that has already left a region remains part of the same visual stream
 * when another scroll continues in that direction. Move its target by the new
 * delta while retaining its sampled position and momentum. Opposite-direction
 * and unrelated-region scrolls must not pull stale content back on screen.
 */
function continueExitThroughShift(
  row: VisualRow,
  shift: VisualRowShift,
): VisualRow {
  const { deltaRows, region } = shift;
  if (!sameRegion(row.motion.region, region)) return row;

  const continuingUpward =
    deltaRows > 0 && row.motion.targetY < region.start;
  const continuingDownward =
    deltaRows < 0 && row.motion.targetY >= region.end;
  if (!continuingUpward && !continuingDownward) return row;

  return {
    ...row,
    motion: retargetRow(row.motion, row.motion.targetY - deltaRows, {
      phase: "exiting",
      region,
    }),
  };
}

/**
 * Presentation history is deliberately bounded to one viewport. Updates can
 * arrive faster than frames (especially in a background tab), and rows that
 * were both introduced and removed between paints provide no useful visual
 * information. Prefer the newest outgoing rows because they are closest to the
 * current canonical viewport.
 */
function capExitingRows(
  rows: readonly VisualRow[],
  viewportRows: number,
): readonly VisualRow[] {
  return rows.length <= viewportRows ? rows : rows.slice(-viewportRows);
}

function sameRegion(left: RowRegion, right: RowRegion): boolean {
  return left.start === right.start && left.end === right.end;
}

function updateActiveRow(
  current: VisualRow,
  row: TerminalRowSnapshot,
  slot: number,
): VisualRow {
  return {
    ...current,
    motion: retargetRow(current.motion, slot),
    row,
    slot,
  };
}

function rowAtSlot(
  state: VisualRowsState,
  byId: ReadonlyMap<string, VisualRow>,
  slot: number,
): VisualRow {
  const id = state.slots[slot];
  const row = id === undefined ? undefined : byId.get(id);
  if (row === undefined || row.slot === null) {
    throw new Error(`visual row state has no active row at slot ${slot}`);
  }
  return row;
}

function requireRow(
  rows: readonly TerminalRowSnapshot[],
  index: number,
): TerminalRowSnapshot {
  const row = rows[index];
  if (row === undefined) throw new RangeError(`missing terminal row ${index}`);
  return row;
}
