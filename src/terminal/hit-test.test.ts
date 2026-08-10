import { describe, expect, it } from "vitest";
import {
  pointInsideTerminalBounds,
  terminalCellForVisualRow,
  terminalColumnAtPoint,
} from "./hit-test.js";
import { fingerprintCells, type TerminalRowSnapshot } from "./snapshot.js";
import { createVisualRows, reconcileVisualRows } from "./visual-rows.js";

const bounds = { height: 200, left: 20, top: 30, width: 800 };

function rows(values: readonly string[]): TerminalRowSnapshot[] {
  return values.map((text, index) => {
    const cells = [...text].map((character) => ({
      bg: 256,
      char: character.codePointAt(0) ?? 0,
      fg: 256,
      flags: 0,
      width: 1,
    }));
    return { cells, fingerprint: fingerprintCells(cells), index, text };
  });
}

describe("terminal hit-test geometry", () => {
  it("maps the half-open rendered width to one-based columns", () => {
    expect(terminalColumnAtPoint(20, bounds, 80)).toBe(1);
    expect(terminalColumnAtPoint(29.999, bounds, 80)).toBe(1);
    expect(terminalColumnAtPoint(30, bounds, 80)).toBe(2);
    expect(terminalColumnAtPoint(819.999, bounds, 80)).toBe(80);
    expect(terminalColumnAtPoint(820, bounds, 80)).toBeUndefined();
  });

  it("rejects invalid and out-of-grid points", () => {
    expect(pointInsideTerminalBounds(20, 30, bounds)).toBe(true);
    expect(pointInsideTerminalBounds(819.9, 229.9, bounds)).toBe(true);
    expect(pointInsideTerminalBounds(19.9, 30, bounds)).toBe(false);
    expect(pointInsideTerminalBounds(20, 230, bounds)).toBe(false);
    expect(
      pointInsideTerminalBounds(Number.NaN, 30, bounds),
    ).toBe(false);
    expect(terminalColumnAtPoint(20, { left: 20, width: 0 }, 80)).toBeUndefined();
  });
});

describe("animated visual-row hit identity", () => {
  it("maps a moving row to its new canonical slot", () => {
    const before = createVisualRows(rows(["one", "two", "three"]));
    const movingId = before.slots[0];
    expect(movingId).toBeDefined();
    const after = reconcileVisualRows(
      before,
      rows(["new", "one", "two"]),
      { deltaRows: -1, region: { start: 0, end: 3 } },
    );

    expect(terminalCellForVisualRow(after, movingId ?? "", 7)).toEqual({
      column: 7,
      row: 2,
    });
    expect(after.rows.find((row) => row.id === movingId)?.motion.y).toBe(0);
  });

  it("makes outgoing rows non-interactive and entering rows interactive", () => {
    const before = createVisualRows(rows(["one", "two", "three"]));
    const outgoingId = before.slots[2];
    const after = reconcileVisualRows(
      before,
      rows(["new", "one", "two"]),
      { deltaRows: -1, region: { start: 0, end: 3 } },
    );
    const entering = after.rows.find((row) => row.motion.phase === "entering");

    expect(
      terminalCellForVisualRow(after, outgoingId ?? "", 1),
    ).toBeUndefined();
    expect(entering).toBeDefined();
    expect(terminalCellForVisualRow(after, entering?.id ?? "", 1)).toEqual({
      column: 1,
      row: 1,
    });
  });
});
