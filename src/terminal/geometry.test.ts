import { describe, expect, it } from "vitest";
import { fitTerminal } from "./geometry.js";

describe("terminal geometry", () => {
  it("fits complete cells into the viewport", () => {
    expect(fitTerminal(801, 481, 10, 20)).toEqual({ cols: 80, rows: 24 });
  });

  it("clamps dimensions to core and server limits", () => {
    expect(fitTerminal(1, 1, 10, 20)).toEqual({ cols: 2, rows: 2 });
    expect(fitTerminal(10_000, 10_000, 10, 20)).toEqual({
      cols: 256,
      rows: 200,
    });
  });
});
