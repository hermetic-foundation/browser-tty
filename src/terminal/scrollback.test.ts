import { describe, expect, it } from "vitest";
import {
  clampScrollbackOffset,
  wheelDeltaInRows,
  WHEEL_LINE_MODE,
  WHEEL_PAGE_MODE,
  WHEEL_PIXEL_MODE,
} from "./scrollback.js";

describe("manual terminal scrollback", () => {
  it("normalizes pixel, line, and page wheel deltas to rows", () => {
    expect(wheelDeltaInRows(40, WHEEL_PIXEL_MODE, 20, 24)).toBe(2);
    expect(wheelDeltaInRows(-3, WHEEL_LINE_MODE, 20, 24)).toBe(-3);
    expect(wheelDeltaInRows(1, WHEEL_PAGE_MODE, 20, 24)).toBe(24);
  });

  it("clamps history offsets and disables them in the alternate screen", () => {
    expect(clampScrollbackOffset(-2, 10, false)).toBe(0);
    expect(clampScrollbackOffset(7.9, 10, false)).toBe(7);
    expect(clampScrollbackOffset(12, 10, false)).toBe(10);
    expect(clampScrollbackOffset(5, 10, true)).toBe(0);
  });

  it("rejects non-finite or unmeasurable wheel input", () => {
    expect(wheelDeltaInRows(Number.NaN, WHEEL_PIXEL_MODE, 20, 24)).toBe(0);
    expect(wheelDeltaInRows(12, WHEEL_PIXEL_MODE, 0, 24)).toBe(0);
    expect(clampScrollbackOffset(Number.POSITIVE_INFINITY, 10, false)).toBe(0);
  });
});
