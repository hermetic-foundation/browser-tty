import { WasmBridge, type TerminalCore } from "@wterm/core";
import { describe, expect, it } from "vitest";
import { rowRegion } from "../animation/index.js";
import {
  cloneScrollbackRow,
  type TerminalHistoryRow,
} from "./history-row.js";
import {
  MAX_AGGREGATED_SCROLL_EVENTS,
  OrderedTerminalOutput,
  captureTerminalCoreProbe,
  contiguousDirtyRegion,
  deriveTerminalScrollEvent,
  type TerminalCoreProbe,
} from "./output-events.js";

const COLS = 8;
const ROWS = 4;

describe("ordered terminal scroll events", () => {
  it.each([
    ["\n", "LF"],
    ["\u000b", "VT"],
    ["\u000c", "FF"],
    ["\u001bD", "IND"],
    ["\u001bE", "NEL"],
  ] as const)("derives a full-screen %s scroll", async (bytes, source) => {
    const core = await preparedCore();
    position(core, ROWS - 1, 0);
    const batch = new OrderedTerminalOutput(core).push(bytes);

    expect(batch.scrollEvents).toHaveLength(1);
    expect(batch.scrollEvents[0]).toMatchObject({
      appendedToHistory: true,
      deltaRows: 1,
      historyRowsAppended: 1,
      region: rowRegion(0, ROWS),
      source,
    });
  });

  it("retains a split IND until its final byte and preserves ordering", async () => {
    const core = await preparedCore();
    position(core, ROWS - 1, 0);
    const output = new OrderedTerminalOutput(core);

    expect(output.push("\u001b")).toMatchObject({
      scrollEvents: [],
      unitsProcessed: 0,
    });
    expect(output.push("D").scrollEvents[0]).toMatchObject({
      deltaRows: 1,
      source: "IND",
    });
  });

  it("reports paired screen transitions even when the final screen is unchanged", async () => {
    const core = await preparedCore();
    const batch = new OrderedTerminalOutput(core).push(
      "\u001b[?1049h\u001b[?1049l",
    );

    expect(core.usingAltScreen()).toBe(false);
    expect(batch.screenTransitioned).toBe(true);
  });

  it("captures a large alternate-screen startup replay in stream order", async () => {
    const core = await preparedCore();
    const screens: boolean[] = [];
    const history: TerminalHistoryRow[] = [];
    const replay = Array.from(
      { length: 40 },
      (_, index) => `A${index.toString().padStart(2, "0")}`,
    ).join("\r\n");

    const batch = new OrderedTerminalOutput(core).push(
      `\u001b[?1049h\u001b[2J\u001b[H${replay}`,
      {
        onAlternateHistoryAppended: (rows) => history.push(...rows),
        onScreenChanged: (usingAltScreen) => screens.push(usingAltScreen),
      },
    );

    expect(core.usingAltScreen()).toBe(true);
    expect(screens).toEqual([true]);
    expect(batch.historyRowsAppended).toBe(36);
    expect(history).toHaveLength(36);
    expect(history.map(historyRowText).slice(-4)).toEqual([
      "A32",
      "A33",
      "A34",
      "A35",
    ]);
    expect(screenText(core).map((row) => row.trimEnd())).toEqual([
      "A36",
      "A37",
      "A38",
      "A39",
    ]);
  });

  it("does not archive alternate partial-region scrolling", async () => {
    const core = await preparedCore();
    const output = new OrderedTerminalOutput(core);
    const history: TerminalHistoryRow[] = [];
    output.push("\u001b[?1049h", {
      onScreenChanged: () => undefined,
    });
    output.push("\u001b[2;3r\u001b[3;1H\n", {
      onAlternateHistoryAppended: (rows) => history.push(...rows),
    });

    expect(history).toEqual([]);
  });

  it("matches Wterm UTF-8 handling for standalone C1 bytes", async () => {
    const input = Uint8Array.from([
      0x90,
      0x41,
      0x9c,
      0x42,
      0x9d,
      0x43,
      0x0a,
      0x44,
    ]);
    const orderedCore = await newCore();
    const directCore = await newCore();

    new OrderedTerminalOutput(orderedCore).push(input);
    directCore.writeRaw(input);

    expect(screenText(orderedCore)).toEqual(screenText(directCore));
    expect(orderedCore.getCursor()).toEqual(directCore.getCursor());
  });

  it("derives reverse index as downward movement", async () => {
    const core = await preparedCore();
    position(core, 0, 0);
    const event = new OrderedTerminalOutput(core).push("\u001bM").scrollEvents[0];

    expect(event).toMatchObject({
      appendedToHistory: false,
      deltaRows: -1,
      region: rowRegion(0, ROWS),
      source: "RI",
    });
  });

  it.each([
    ["\u001b[2S", "SU", 2, 0, true],
    ["\u001b[2T", "SD", -2, 0, false],
    ["\u001b[2L", "IL", -2, 1, false],
    ["\u001b[2M", "DL", 2, 1, false],
  ] as const)(
    "derives exact %s direction, count, and region",
    async (sequence, source, deltaRows, cursorRow, appendedToHistory) => {
      const core = await preparedCore();
      position(core, cursorRow, 0);
      const event = new OrderedTerminalOutput(core).push(sequence).scrollEvents[0];

      expect(event).toMatchObject({
        appendedToHistory,
        deltaRows,
        region: rowRegion(cursorRow, ROWS),
        source,
      });
    },
  );

  it("clamps a counted scroll to its actual dirty region", async () => {
    const core = await preparedCore();
    const event = new OrderedTerminalOutput(core).push("\u001b[999S").scrollEvents[0];

    expect(event).toMatchObject({
      deltaRows: ROWS,
      historyRowsAppended: ROWS,
      region: rowRegion(0, ROWS),
    });
  });

  it("uses dirty rows for an exact partial scroll region", async () => {
    const core = await preparedCore();
    core.writeString("\u001b[2;3r\u001b[3;1H");
    const event = new OrderedTerminalOutput(core).push("\n").scrollEvents[0];

    expect(event).toMatchObject({
      appendedToHistory: false,
      deltaRows: 1,
      region: rowRegion(1, 3),
      source: "LF",
    });
  });

  it("classifies a top-anchored primary margin as history", async () => {
    const core = await preparedCore();
    core.writeString("\u001b[1;3r\u001b[3;1H");
    const event = new OrderedTerminalOutput(core).push("\u001b[S").scrollEvents[0];

    expect(event).toMatchObject({
      appendedToHistory: true,
      historyRowsAppended: 1,
      region: rowRegion(0, 3),
      source: "SU",
    });
  });

  it("detects autowrap as a printable scroll boundary", async () => {
    const core = await preparedCore();
    position(core, ROWS - 1, COLS - 1);
    core.writeString("X");
    core.clearDirty();

    const event = new OrderedTerminalOutput(core).push("Y").scrollEvents[0];

    expect(event).toMatchObject({
      appendedToHistory: true,
      deltaRows: 1,
      region: rowRegion(0, ROWS),
      source: "autowrap",
    });
  });

  it("does not emit before wrap-pending actually scrolls", async () => {
    const core = await preparedCore();
    position(core, ROWS - 1, COLS - 1);
    const output = new OrderedTerminalOutput(core);

    expect(output.push("X").scrollEvents).toEqual([]);
    expect(output.push("Y").scrollEvents[0]).toMatchObject({
      source: "autowrap",
    });
  });

  it("does not classify an ordinary wrap above the bottom as a scroll", async () => {
    const core = await preparedCore();
    position(core, 1, COLS - 1);
    core.writeString("X");
    core.clearDirty();

    expect(new OrderedTerminalOutput(core).push("Y").scrollEvents).toEqual([]);
  });

  it("uses dirty flags even when every shifted row is blank", async () => {
    const core = await newCore();
    core.writeString("\u001b[2J\u001b[4;1H");
    const event = new OrderedTerminalOutput(core).push("\n").scrollEvents[0];

    expect(event).toMatchObject({
      deltaRows: 1,
      region: rowRegion(0, ROWS),
      source: "LF",
    });
  });

  it("never mistakes an absolute redraw for a scroll", async () => {
    const core = await preparedCore();
    const output = new OrderedTerminalOutput(core);
    const batch = output.push(
      "\u001b[1;1HB\u001b[K\u001b[2;1HC\u001b[K" +
        "\u001b[3;1HD\u001b[K\u001b[4;1HE\u001b[K",
    );

    expect(batch.scrollEvents).toEqual([]);
    expect(batch.presentationInvalidated).toBe(true);
    expect(screenText(core).map((row) => row.trimEnd())).toEqual([
      "B",
      "C",
      "D",
      "E",
    ]);
  });

  it("invalidates a semantic shift followed by an unrelated redraw", async () => {
    const core = await preparedCore();
    position(core, ROWS - 1, 0);
    const redraw = Array.from(
      { length: ROWS },
      (_, row) => `\u001b[${row + 1};1H\u001b[2KX${row + 1}`,
    ).join("");

    const batch = new OrderedTerminalOutput(core).push(`\n${redraw}`);

    expect(batch.scrollEvents).toHaveLength(1);
    expect(batch.presentationInvalidated).toBe(true);
  });

  it("keeps a scroll valid while its incoming edge is populated", async () => {
    const core = await preparedCore();
    position(core, ROWS - 1, 0);

    const batch = new OrderedTerminalOutput(core).push("\nINCOMING");

    expect(batch.scrollEvents).toHaveLength(1);
    expect(batch.presentationInvalidated).toBe(false);
  });

  it.each(["LF", "autowrap"] as const)(
    "uses semantic history evidence for saturated %s",
    async (scenario) => {
      const core = await preparedCore();
      saturateHistory(core);
      const saturatedCount = core.getScrollbackCount();
      expect(saturatedCount).toBeGreaterThan(0);

      if (scenario === "autowrap") {
        position(core, ROWS - 1, COLS - 1);
        core.writeString("X");
        core.clearDirty();
      } else {
        position(core, ROWS - 1, 0);
      }

      const event = new OrderedTerminalOutput(core).push(
        scenario === "autowrap" ? "Y" : "\n",
      ).scrollEvents[0];

      expect(core.getScrollbackCount()).toBe(saturatedCount);
      expect(event).toMatchObject({
        appendedToHistory: true,
        historyCounterDelta: 0,
        historyEvidence: "semantic",
        historyRowsAppended: 1,
        source: scenario === "autowrap" ? "autowrap" : "LF",
      });
    },
  );

  it("counts saturated full-screen SU history semantically", async () => {
    const core = await preparedCore();
    saturateHistory(core);
    const saturatedCount = core.getScrollbackCount();
    const event = new OrderedTerminalOutput(core).push("\u001b[2S").scrollEvents[0];

    expect(core.getScrollbackCount()).toBe(saturatedCount);
    expect(event).toMatchObject({
      appendedToHistory: true,
      deltaRows: 2,
      historyCounterDelta: 0,
      historyEvidence: "semantic",
      historyRowsAppended: 2,
      source: "SU",
    });
  });

  it.each(["LF", "autowrap"] as const)(
    "captures exact saturated rows across probed and cached %s writes",
    async (scenario) => {
      const core = await preparedCore();
      saturateLabeledHistory(core);
      const expected = oldestHistoryRows(core, 2);
      const evicted: TerminalHistoryRow[] = [];
      const output = new OrderedTerminalOutput(core);

      let payload: string;
      if (scenario === "LF") {
        position(core, core.getRows() - 1, 0);
        payload = "\n\n";
      } else {
        position(core, core.getRows() - 1, core.getCols() - 1);
        core.writeString("X");
        core.clearDirty();
        payload = `Y${"A".repeat(core.getCols() - 1)}Z`;
      }

      const batch = output.push(payload, {
        onHistoryEvicted: (rows) => evicted.push(...rows),
      });

      expect(batch.historyRowsAppended).toBe(2);
      expect(evicted).toEqual(expected);
    },
  );

  it("emits only the overwritten prefix when counted SU partly saturates", async () => {
    const core = await preparedCore();
    saturateLabeledHistory(core);
    core.resize(COLS, ROWS + 1);
    core.clearDirty();
    const countBefore = core.getScrollbackCount();
    const expected = oldestHistoryRows(core, 1);
    const evicted: TerminalHistoryRow[] = [];
    position(core, core.getRows() - 1, 0);

    const event = new OrderedTerminalOutput(core).push("\u001b[2S", {
      onHistoryEvicted: (rows) => evicted.push(...rows),
    }).scrollEvents[0];

    expect(core.getScrollbackCount()).toBe(countBefore + 1);
    expect(event).toMatchObject({
      historyCounterDelta: 1,
      historyRowsAppended: 2,
      source: "SU",
    });
    expect(evicted).toEqual(expected);
  });

  it("captures counted SU evictions oldest-to-newest", async () => {
    const core = await preparedCore();
    saturateLabeledHistory(core);
    const expected = oldestHistoryRows(core, 3);
    const callbacks: TerminalHistoryRow[][] = [];

    new OrderedTerminalOutput(core).push("\u001b[3S", {
      onHistoryEvicted: (rows) => callbacks.push([...rows]),
    });

    expect(callbacks).toEqual([expected]);
  });

  it("captures saturated top-anchored partial-margin evictions", async () => {
    const core = await preparedCore();
    saturateLabeledHistory(core);
    const expected = oldestHistoryRows(core, 1);
    const evicted: TerminalHistoryRow[] = [];
    const output = new OrderedTerminalOutput(core);
    output.push("\u001b[1;3r\u001b[3;1H");

    const batch = output.push("\n\u001b[1;1H", {
      onHistoryEvicted: (rows) => evicted.push(...rows),
    });

    expect(batch.historyRowsAppended).toBe(1);
    expect(evicted).toEqual(expected);
  });

  it("reports a history clear while the alternate screen is active", async () => {
    const core = await preparedCore();
    saturateLabeledHistory(core);
    const output = new OrderedTerminalOutput(core);
    output.push("\u001b[?1049h");
    let clearCalls = 0;

    const batch = output.push("\u001b[3J", {
      onHistoryCleared: () => {
        clearCalls += 1;
      },
    });

    expect(core.usingAltScreen()).toBe(true);
    // The package's Nix-built Wterm patch preserves primary history here. The
    // npm inline test core remains upstream and clears its ring.
    expect(core.getScrollbackCount()).toBe(0);
    expect(batch.historyCleared).toBe(true);
    expect(clearCalls).toBe(1);
  });

  it("coalesces large printable streams without retaining per-unit probes", async () => {
    const core = await preparedCore();
    position(core, ROWS - 1, 0);
    let observed = 0;
    const batch = new OrderedTerminalOutput(core).push("\n".repeat(100), {
      observeUnit: () => {
        observed += 1;
      },
    });

    expect(batch).toMatchObject({
      historyRowsAppended: 100,
      overflowed: false,
      unitsProcessed: 100,
    });
    expect(batch.scrollEvents).toHaveLength(1);
    expect(batch.scrollEvents[0]).toMatchObject({ deltaRows: ROWS });
    expect(observed).toBe(100);
  });

  it("matches scalar processing across repeated bottom-edge autowraps", async () => {
    const fastCore = await preparedCore();
    const scalarCore = await preparedCore();
    position(fastCore, ROWS - 1, 0);
    position(scalarCore, ROWS - 1, 0);
    const payload = "abcdefgh".repeat(5);

    const fast = new OrderedTerminalOutput(fastCore).push(payload);
    const scalar = new OrderedTerminalOutput(scalarCore).push(payload, {
      observeUnit: () => undefined,
    });

    expect(screenText(fastCore)).toEqual(screenText(scalarCore));
    expect(fastCore.getCursor()).toEqual(scalarCore.getCursor());
    expect(fastCore.getScrollbackCount()).toBe(scalarCore.getScrollbackCount());
    expect(fast.historyRowsAppended).toBe(scalar.historyRowsAppended);
    expect(fast.scrollEvents).toEqual(scalar.scrollEvents);
  });

  it("avoids per-row probes for a saturated CRLF burst", async () => {
    const core = await preparedCore();
    position(core, ROWS - 1, 0);
    const historyBefore = core.getScrollbackCount();
    let evictedRows = 0;
    let dirtyReads = 0;
    const counted = countDirtyReads(core, () => {
      dirtyReads += 1;
    });

    const batch = new OrderedTerminalOutput(counted).push(
      "X\r\n".repeat(1_200),
      {
        onHistoryEvicted: (rows) => {
          evictedRows += rows.length;
        },
      },
    );

    expect(batch.historyRowsAppended).toBe(1_200);
    expect(batch.unitsProcessed).toBe(3_600);
    expect(evictedRows).toBe(
      batch.historyRowsAppended -
        (core.getScrollbackCount() - historyBefore),
    );
    expect(dirtyReads).toBeLessThanOrEqual(ROWS * 2);
  });

  it("invalidates cached scroll geometry after margins change", async () => {
    const core = await preparedCore();
    position(core, ROWS - 1, 0);
    const output = new OrderedTerminalOutput(core);
    expect(output.push("\n").scrollEvents[0]?.region).toEqual(
      rowRegion(0, ROWS),
    );

    output.push("\u001b[2;3r\u001b[3;1H");
    expect(output.push("\n").scrollEvents[0]?.region).toEqual(
      rowRegion(1, 3),
    );
  });

  it("bounds diverse aggregate events and requests a presentation snap", async () => {
    const core = await preparedCore();
    const alternating = Array.from(
      { length: MAX_AGGREGATED_SCROLL_EVENTS + 10 },
      () => "\u001b[4;1H\n\u001b[1;1H\u001bM",
    ).join("");
    const batch = new OrderedTerminalOutput(core).push(alternating);

    expect(batch.overflowed).toBe(true);
    expect(batch.scrollEvents).toHaveLength(MAX_AGGREGATED_SCROLL_EVENTS);
  });
});

describe("dirty region derivation", () => {
  it("returns one half-open interval and rejects disjoint dirt", () => {
    expect(contiguousDirtyRegion([false, true, true, false])).toEqual(
      rowRegion(1, 3),
    );
    expect(contiguousDirtyRegion([true, false, true])).toBeNull();
    expect(contiguousDirtyRegion([false, false])).toBeNull();
  });

  it("rejects non-scroll semantics and screen transitions", () => {
    const before = probe({ dirtyRows: [false, false] });
    const dirty = probe({ dirtyRows: [true, true] });
    const alternate = probe({ dirtyRows: [true, true], usingAltScreen: true });

    expect(deriveTerminalScrollEvent({ kind: "other" }, before, dirty)).toBeNull();
    expect(
      deriveTerminalScrollEvent(
        { kind: "forward-line", command: "LF" },
        before,
        alternate,
      ),
    ).toBeNull();
  });
});

async function newCore(): Promise<TerminalCore> {
  const core = await WasmBridge.load();
  core.init(COLS, ROWS);
  return core;
}

async function preparedCore(): Promise<TerminalCore> {
  const core = await newCore();
  core.writeString("\u001b[2J");
  for (let row = 0; row < ROWS; row += 1) {
    core.writeString(`\u001b[${row + 1};1HR${row + 1}`);
  }
  core.writeString("\u001b[1;1H");
  core.clearDirty();
  return core;
}

function position(core: TerminalCore, row: number, column: number): void {
  core.writeString(`\u001b[${row + 1};${column + 1}H`);
  core.clearDirty();
}

function saturateHistory(core: TerminalCore): void {
  position(core, ROWS - 1, 0);
  let unchanged = 0;
  let previous = core.getScrollbackCount();

  for (let index = 0; index < 5_000 && unchanged < 3; index += 1) {
    core.writeString("\n");
    const next = core.getScrollbackCount();
    unchanged = next === previous && next > 0 ? unchanged + 1 : 0;
    previous = next;
  }
  core.clearDirty();
}

function saturateLabeledHistory(core: TerminalCore): void {
  position(core, core.getRows() - 1, 0);
  let unchanged = 0;
  let previous = core.getScrollbackCount();

  for (let index = 0; index < 5_000 && unchanged < 3; index += 1) {
    const label = `H${index.toString(36).padStart(5, "0")}`;
    core.writeString(`\r${label}\n`);
    const next = core.getScrollbackCount();
    unchanged = next === previous && next > 0 ? unchanged + 1 : 0;
    previous = next;
  }
  core.clearDirty();
}

function oldestHistoryRows(
  core: TerminalCore,
  count: number,
): TerminalHistoryRow[] {
  const historyCount = core.getScrollbackCount();
  return Array.from({ length: Math.min(count, historyCount) }, (_, index) =>
    cloneScrollbackRow(core, historyCount - 1 - index),
  );
}

function screenText(core: TerminalCore): string[] {
  return Array.from({ length: core.getRows() }, (_, row) =>
    Array.from({ length: core.getCols() }, (_, column) => {
      const character = core.getCell(row, column).char;
      return character === 0 ? " " : String.fromCodePoint(character);
    }).join(""),
  );
}

function historyRowText(row: TerminalHistoryRow): string {
  return row.cells
    .slice(0, row.lineLength)
    .map((cell) => (cell.char === 0 ? " " : String.fromCodePoint(cell.char)))
    .join("")
    .trimEnd();
}

function probe(overrides: Partial<TerminalCoreProbe> = {}): TerminalCoreProbe {
  return {
    cols: 2,
    cursor: { col: 0, row: 0, visible: true },
    dirtyRows: [false, false],
    rows: 2,
    scrollbackCount: 0,
    usingAltScreen: false,
    ...overrides,
  };
}

function countDirtyReads(
  core: TerminalCore,
  onRead: () => void,
): TerminalCore {
  return new Proxy(core, {
    get(target, property, receiver) {
      if (property === "isDirtyRow") {
        return (row: number) => {
          onRead();
          return target.isDirtyRow(row);
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
