import {
  stepSpring,
  type SpringOverrides,
  type SpringState,
} from "./spring.ts";

/** A half-open row interval: `start` is included and `end` is excluded. */
export interface RowRegion {
  readonly start: number;
  readonly end: number;
}

export type RowPhase = "entering" | "present" | "exiting";

/** Presentation-only motion for one rendered terminal row. */
export interface RowMotion {
  readonly key: string;
  readonly phase: RowPhase;
  readonly region: RowRegion;
  readonly targetY: number;
  readonly velocity: number;
  readonly y: number;
}

export interface RowRetarget {
  readonly phase?: RowPhase;
  readonly region?: RowRegion;
}

export interface RegionPixelBounds {
  readonly bottom: number;
  readonly height: number;
  readonly top: number;
}

/** Insets suitable for clipping a one-row element against a scroll region. */
export interface RowClip {
  readonly insetBottom: number;
  readonly insetTop: number;
  readonly visible: boolean;
  readonly visibleHeight: number;
}

export function rowRegion(start: number, end: number): RowRegion {
  const region = { start, end };
  assertRowRegion(region);
  return region;
}

export function assertRowRegion(region: RowRegion): void {
  if (!Number.isInteger(region.start) || region.start < 0) {
    throw new RangeError("row region start must be a non-negative integer");
  }
  if (!Number.isInteger(region.end) || region.end <= region.start) {
    throw new RangeError("row region end must be an integer after start");
  }
}

export function createRowMotion(
  key: string,
  y: number,
  region: RowRegion,
  phase: RowPhase = "present",
): RowMotion {
  assertCoordinate("y", y);
  assertRowRegion(region);

  return { key, phase, region, targetY: y, velocity: 0, y };
}

/**
 * Retarget a row without resetting its current position or velocity. This is
 * what keeps consecutive scrolls continuous while the first is still moving.
 */
export function retargetRow(
  row: RowMotion,
  targetY: number,
  updates: RowRetarget = {},
): RowMotion {
  assertRowMotion(row);
  assertCoordinate("targetY", targetY);
  const region = updates.region ?? row.region;
  assertRowRegion(region);

  return {
    ...row,
    phase: updates.phase ?? row.phase,
    region,
    targetY,
  };
}

/** Advance one row using the same exact spring used for scalar motion. */
export function stepRow(
  row: RowMotion,
  deltaSeconds: number,
  options: SpringOverrides = {},
): RowMotion {
  assertRowMotion(row);
  const next = stepSpring(toSpringState(row), deltaSeconds, options);

  return {
    ...row,
    velocity: next.velocity,
    y: next.position,
  };
}

/** Convert a logical row region into pixel-space clipping bounds. */
export function regionPixelBounds(
  region: RowRegion,
  rowHeight: number,
): RegionPixelBounds {
  assertRowRegion(region);
  assertRowHeight(rowHeight);
  const top = region.start * rowHeight;
  const bottom = region.end * rowHeight;

  return { bottom, height: bottom - top, top };
}

/**
 * Compute local top/bottom clip insets for a row at fractional coordinate `y`.
 * All returned distances are pixels and are clamped to one row's height.
 */
export function clipRowToRegion(
  y: number,
  region: RowRegion,
  rowHeight: number,
): RowClip {
  assertCoordinate("y", y);
  const bounds = regionPixelBounds(region, rowHeight);
  const rowTop = y * rowHeight;
  const rowBottom = rowTop + rowHeight;
  const intersectionTop = Math.max(rowTop, bounds.top);
  const intersectionBottom = Math.min(rowBottom, bounds.bottom);
  const visibleHeight = Math.max(0, intersectionBottom - intersectionTop);

  if (visibleHeight === 0) {
    return rowBottom <= bounds.top
      ? {
          insetBottom: 0,
          insetTop: rowHeight,
          visible: false,
          visibleHeight: 0,
        }
      : {
          insetBottom: rowHeight,
          insetTop: 0,
          visible: false,
          visibleHeight: 0,
        };
  }

  return {
    insetBottom: Math.max(0, rowBottom - bounds.bottom),
    insetTop: Math.max(0, bounds.top - rowTop),
    visible: true,
    visibleHeight,
  };
}

function toSpringState(row: RowMotion): SpringState {
  return {
    position: row.y,
    target: row.targetY,
    velocity: row.velocity,
  };
}

function assertRowMotion(row: RowMotion): void {
  if (row.key.length === 0) {
    throw new RangeError("row key must not be empty");
  }
  assertCoordinate("y", row.y);
  assertCoordinate("targetY", row.targetY);
  assertCoordinate("velocity", row.velocity);
  assertRowRegion(row.region);
}

function assertCoordinate(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be finite`);
  }
}

function assertRowHeight(rowHeight: number): void {
  if (!Number.isFinite(rowHeight) || rowHeight <= 0) {
    throw new RangeError("rowHeight must be a positive finite number");
  }
}
