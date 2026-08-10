import type { CellData } from "@wterm/core";
import { describe, expect, it } from "vitest";
import { rowRegion } from "../animation/index.js";
import { fingerprintCells, type TerminalRowSnapshot } from "./snapshot.js";
import {
  advanceVisualRows,
  createVisualRows,
  reconcileVisualRows,
  visualRowsMoving,
} from "./visual-rows.js";

const exactSpring = {
  angularFrequency: 16,
  positionEpsilon: 0,
  velocityEpsilon: 0,
};

describe("visual terminal rows", () => {
  it("keeps retained row ids and adds entering and outgoing rows", () => {
    const initial = createVisualRows(rows("A", "B", "C", "D"));
    const shifted = reconcileVisualRows(
      initial,
      rows("B", "C", "D", "E"),
      { deltaRows: 1, region: rowRegion(0, 4) },
    );

    expect(shifted.slots.slice(0, 3)).toEqual(initial.slots.slice(1));
    expect(shifted.slots[3]).not.toBe(initial.slots[3]);

    const outgoing = shifted.rows.find((row) => row.slot === null);
    expect(outgoing).toMatchObject({
      id: initial.slots[0],
      motion: { phase: "exiting", targetY: -1, y: 0 },
    });
    const entering = shifted.rows.find((row) => row.slot === 3);
    expect(entering).toMatchObject({
      motion: { phase: "entering", targetY: 3, y: 4 },
      row: { text: "E" },
    });
  });

  it("moves through fractional coordinates with the exact spring", () => {
    const shifted = reconcileVisualRows(
      createVisualRows(rows("A", "B", "C", "D")),
      rows("B", "C", "D", "E"),
      { deltaRows: 1, region: rowRegion(0, 4) },
    );
    const advanced = advanceVisualRows(shifted, 1 / 60, exactSpring);
    const retained = advanced.rows.find((row) => row.slot === 0);

    expect(retained?.motion.y).toBeGreaterThan(0);
    expect(retained?.motion.y).toBeLessThan(1);
    expect(Number.isInteger(retained?.motion.y)).toBe(false);
    expect(retained?.motion.velocity).toBeLessThan(0);
  });

  it("preserves position and momentum across rapid retargets", () => {
    const once = reconcileVisualRows(
      createVisualRows(rows("A", "B", "C", "D")),
      rows("B", "C", "D", "E"),
      { deltaRows: 1, region: rowRegion(0, 4) },
    );
    const moving = advanceVisualRows(once, 1 / 60, exactSpring);
    const rowCBefore = moving.rows.find((row) => row.row.text === "C" && row.slot !== null);
    const twice = reconcileVisualRows(moving, rows("C", "D", "E", "F"), {
      deltaRows: 1,
      region: rowRegion(0, 4),
    });
    const rowCAfter = twice.rows.find((row) => row.id === rowCBefore?.id);

    expect(rowCAfter?.motion.y).toBe(rowCBefore?.motion.y);
    expect(rowCAfter?.motion.velocity).toBe(rowCBefore?.motion.velocity);
    expect(rowCAfter?.motion.targetY).toBe(0);
  });

  it("retargets older outgoing rows through consecutive upward scrolls", () => {
    const region = rowRegion(0, 4);
    const once = reconcileVisualRows(
      createVisualRows(rows("A", "B", "C", "D")),
      rows("B", "C", "D", "E"),
      { deltaRows: 1, region },
    );
    const moving = advanceVisualRows(once, 1 / 60, exactSpring);
    const rowABefore = moving.rows.find((row) => row.row.text === "A");
    const twice = reconcileVisualRows(moving, rows("C", "D", "E", "F"), {
      deltaRows: 1,
      region,
    });
    const rowAAfter = twice.rows.find((row) => row.id === rowABefore?.id);
    const rowB = twice.rows.find(
      (row) => row.slot === null && row.row.text === "B",
    );

    expect(rowAAfter?.motion).toMatchObject({
      phase: "exiting",
      targetY: -2,
      velocity: rowABefore?.motion.velocity,
      y: rowABefore?.motion.y,
    });
    expect(rowB?.motion.targetY).toBe(-1);
    expect(
      (rowB?.motion.targetY ?? 0) - (rowAAfter?.motion.targetY ?? 0),
    ).toBe(1);
  });

  it("does not pull stale outgoing content back during a direction reversal", () => {
    const region = rowRegion(0, 4);
    const upward = reconcileVisualRows(
      createVisualRows(rows("A", "B", "C", "D")),
      rows("B", "C", "D", "E"),
      { deltaRows: 1, region },
    );
    const rowA = upward.rows.find((row) => row.row.text === "A");
    const downward = reconcileVisualRows(upward, rows("Z", "B", "C", "D"), {
      deltaRows: -1,
      region,
    });

    expect(
      downward.rows.find((row) => row.id === rowA?.id)?.motion.targetY,
    ).toBe(-1);
  });

  it("bounds retained presentation rows during frame-starved output", () => {
    const rowCount = 12;
    const region = rowRegion(0, rowCount);
    let state = createVisualRows(numberedRows(0, rowCount));

    for (let shift = 1; shift <= 2_000; shift += 1) {
      state = reconcileVisualRows(
        state,
        numberedRows(shift, rowCount),
        { deltaRows: 1, region },
      );
      expect(state.rows.filter((row) => row.slot === null).length).toBeLessThanOrEqual(
        rowCount,
      );
      expect(state.rows.length).toBeLessThanOrEqual(rowCount * 2);
    }

    const exitingTargets = state.rows
      .filter((row) => row.slot === null)
      .map((row) => row.motion.targetY)
      .sort((left, right) => left - right);
    expect(exitingTargets).toEqual(
      Array.from({ length: rowCount }, (_, index) => index - rowCount),
    );
  });

  it("updates edits and cursor-driven snapshots without retargeting motion", () => {
    const once = reconcileVisualRows(
      createVisualRows(rows("A", "B", "C", "D")),
      rows("B", "C", "D", "E"),
      { deltaRows: 1, region: rowRegion(0, 4) },
    );
    const moving = advanceVisualRows(once, 1 / 60, exactSpring);
    const before = moving.rows.find((row) => row.slot === 1);
    const edited = reconcileVisualRows(moving, rows("B", "changed", "D", "E"), null);
    const after = edited.rows.find((row) => row.slot === 1);

    expect(after?.id).toBe(before?.id);
    expect(after?.motion).toEqual(before?.motion);
    expect(after?.row.text).toBe("changed");
  });

  it("clips identity changes to a partial region", () => {
    const initial = createVisualRows(rows("head", "A", "B", "C", "foot"));
    const shifted = reconcileVisualRows(
      initial,
      rows("head", "B", "C", "D", "foot"),
      { deltaRows: 1, region: rowRegion(1, 4) },
    );

    expect(shifted.slots[0]).toBe(initial.slots[0]);
    expect(shifted.slots[4]).toBe(initial.slots[4]);
    expect(shifted.rows.find((row) => row.slot === 0)?.motion.targetY).toBe(0);
    expect(shifted.rows.find((row) => row.slot === 4)?.motion.targetY).toBe(4);
    expect(shifted.rows.find((row) => row.slot === null)?.motion.region).toEqual(
      rowRegion(1, 4),
    );
  });

  it("supports downward scrolls with symmetric edge motion", () => {
    const initial = createVisualRows(rows("A", "B", "C", "D"));
    const shifted = reconcileVisualRows(
      initial,
      rows("Z", "A", "B", "C"),
      { deltaRows: -1, region: rowRegion(0, 4) },
    );

    expect(shifted.rows.find((row) => row.slot === 0)?.motion).toMatchObject({
      targetY: 0,
      y: -1,
    });
    expect(shifted.rows.find((row) => row.slot === null)?.motion).toMatchObject({
      targetY: 4,
      y: 3,
    });
  });

  it("snaps and removes outgoing presentation rows for reduced motion", () => {
    const shifted = reconcileVisualRows(
      createVisualRows(rows("A", "B", "C", "D")),
      rows("B", "C", "D", "E"),
      { deltaRows: 1, region: rowRegion(0, 4) },
    );
    const snapped = advanceVisualRows(shifted, 0, { reducedMotion: true });

    expect(snapped.rows).toHaveLength(4);
    expect(snapped.rows.every((row) => row.slot !== null)).toBe(true);
    expect(snapped.rows.every((row) => row.motion.y === row.motion.targetY)).toBe(
      true,
    );
    expect(visualRowsMoving(snapped)).toBe(false);
  });

  it("resets safely when row count changes", () => {
    const initial = createVisualRows(rows("A", "B", "C"));
    const resized = reconcileVisualRows(initial, rows("A", "B"), null);

    expect(resized.rows).toHaveLength(2);
    expect(resized.slots).not.toEqual(initial.slots.slice(0, 2));
    expect(resized.rows.every((row) => row.motion.velocity === 0)).toBe(true);
  });
});

function rows(...lines: string[]): TerminalRowSnapshot[] {
  return lines.map((text, index) => {
    const cells: CellData[] = [...text].map((character) => ({
      bg: 256,
      char: character.codePointAt(0) ?? 0,
      fg: 256,
      flags: 0,
      width: 1,
    }));
    return { cells, fingerprint: fingerprintCells(cells), index, text };
  });
}

function numberedRows(start: number, count: number): TerminalRowSnapshot[] {
  return rows(
    ...Array.from({ length: count }, (_, index) => `row-${start + index}`),
  );
}
