import { describe, expect, it } from "vitest";
import { CELL_FLAGS } from "./colors.js";
import { makeRuns } from "./renderer.js";

describe("terminal renderer runs", () => {
  it("isolates the cursor cell without discarding its underlying appearance", () => {
    const runs = makeRuns(
      [
        { char: 65, fg: 7, bg: 4, flags: CELL_FLAGS.bold, width: 1 },
        {
          char: 66,
          fg: 256,
          fgRgb: 0xfedcba,
          bg: 256,
          bgRgb: 0x123456,
          flags: CELL_FLAGS.dim,
          width: 1,
        },
        { char: 67, fg: 7, bg: 4, flags: CELL_FLAGS.bold, width: 1 },
      ],
      1,
    );

    expect(runs).toHaveLength(3);
    expect(runs.map(({ cursor, text }) => ({ cursor, text }))).toEqual([
      { cursor: false, text: "A" },
      { cursor: true, text: "B" },
      { cursor: false, text: "C" },
    ]);
    expect(runs[1]?.appearance).toEqual({
      color: "rgb(254,220,186)",
      backgroundColor: "rgb(18,52,86)",
      foregroundOpacity: "0.5",
    });
  });

  it("keeps concealed cells in the rendered text and preserves their background", () => {
    const [run] = makeRuns(
      [
        {
          char: 32,
          fg: 1,
          bg: 3,
          flags: CELL_FLAGS.invisible,
          width: 1,
        },
      ],
      undefined,
    );

    expect(run).toMatchObject({
      text: " ",
      appearance: {
        color: "var(--terminal-color-1)",
        backgroundColor: "var(--terminal-color-3)",
        foregroundOpacity: "0",
      },
    });
  });
});
