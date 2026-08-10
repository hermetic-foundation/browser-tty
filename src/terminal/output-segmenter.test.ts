import { describe, expect, it } from "vitest";
import {
  MAX_OUTPUT_SEGMENT_BYTES,
  TerminalOutputSegmenter,
  type TerminalOutputUnit,
} from "./output-segmenter.js";

const encoder = new TextEncoder();

describe("TerminalOutputSegmenter", () => {
  it("retains split CSI state and parses counted scroll commands", () => {
    const segmenter = new TerminalOutputSegmenter();

    expect(segmenter.push("\u001b[")).toEqual([]);
    expect(segmenter.push("2")).toEqual([]);
    const [unit] = segmenter.push("S");

    expect(unit?.hint).toEqual({ kind: "counted-scroll", command: "SU", count: 2 });
    expect(text(unit)).toBe("\u001b[2S");
  });

  it.each([
    ["\u001b[S", "SU", 1],
    ["\u001b[0T", "SD", 1],
    ["\u001b[12L", "IL", 12],
    ["\u001b[3M", "DL", 3],
  ] as const)("recognizes %s", (sequence, command, count) => {
    const [unit] = new TerminalOutputSegmenter().push(sequence);
    expect(unit?.hint).toEqual({ kind: "counted-scroll", command, count });
  });

  it("recognizes UTF-8-mode forward and reverse index spellings", () => {
    const segmenter = new TerminalOutputSegmenter();
    const units = segmenter.push(
      Uint8Array.from([
        0x0a,
        0x0b,
        0x0c,
        0x1b,
        0x44,
        0x1b,
        0x45,
        0x1b,
        0x4d,
        0x84,
        0x85,
        0x8d,
      ]),
    );

    expect(units.map((unit) => unit.hint)).toEqual([
      { kind: "forward-line", command: "LF" },
      { kind: "forward-line", command: "VT" },
      { kind: "forward-line", command: "FF" },
      { kind: "forward-line", command: "IND" },
      { kind: "forward-line", command: "NEL" },
      { kind: "reverse-index", command: "RI" },
      { kind: "other" },
      { kind: "other" },
      { kind: "other" },
    ]);
  });

  it("passes standalone C1 bytes without buffering following output", () => {
    const bytes = Uint8Array.from([
      0x90,
      0x41,
      0x9c,
      0x42,
      0x9d,
      0x43,
      0x0a,
    ]);
    const units = new TerminalOutputSegmenter().push(bytes);

    expect(concatenate(units)).toEqual(bytes);
    expect(units.map((unit) => unit.hint.kind)).toEqual([
      "other",
      "print",
      "other",
      "print",
      "other",
      "print",
      "forward-line",
    ]);
  });

  it("emits one Unicode scalar per printable boundary across UTF-8 chunks", () => {
    const segmenter = new TerminalOutputSegmenter();
    const encoded = encoder.encode("A界🙂e\u0301");
    const units: TerminalOutputUnit[] = [];

    for (const byte of encoded) units.push(...segmenter.push(Uint8Array.of(byte)));

    expect(units.map((unit) => unit.hint.kind)).toEqual([
      "print",
      "print",
      "print",
      "print",
      "print",
    ]);
    expect(concatenate(units)).toEqual(encoded);
    expect(units.map(text)).toEqual(["A", "界", "🙂", "e", "́"]);
  });

  it("coalesces complete printable scalars for the production path", () => {
    const input = "A界🙂e\u0301".repeat(1_000);
    const units = new TerminalOutputSegmenter().pushRuns(input);

    expect(units).toHaveLength(1);
    expect(units[0]?.hint).toEqual({ kind: "print" });
    expect(units[0]?.scalarCount).toBe(5_000);
    expect(textBytes(concatenate(units))).toBe(input);
  });

  it("keeps controls isolated and incomplete UTF-8 pending in run mode", () => {
    const segmenter = new TerminalOutputSegmenter();
    const first = segmenter.pushRuns(Uint8Array.from([0x61, 0x62, 0x0d, 0x0a, 0xf0, 0x9f]));
    const second = segmenter.pushRuns(Uint8Array.from([0x99, 0x82, 0x63]));

    expect(first.map(text)).toEqual(["ab", "\r", "\n"]);
    expect(second.map(text)).toEqual(["🙂", "c"]);
    expect(concatenate([...first, ...second])).toEqual(
      encoder.encode("ab\r\n🙂c"),
    );
  });

  it("keeps control bytes inside OSC opaque, including a split ST", () => {
    const segmenter = new TerminalOutputSegmenter();

    expect(segmenter.push("\u001b]title\npart\u001b")).toEqual([]);
    const units = segmenter.push("\\after");

    expect(units[0]?.hint).toEqual({ kind: "other" });
    expect(text(units[0])).toBe("\u001b]title\npart\u001b\\");
    expect(units.slice(1).map(text)).toEqual(["a", "f", "t", "e", "r"]);
  });

  it.each(["\u0018", "\u001a"])(
    "aborts a control string on %j and resumes ground parsing",
    (cancel) => {
      const segmenter = new TerminalOutputSegmenter();

      expect(segmenter.push("\u001b]unfinished")).toEqual([]);
      const cancelled = segmenter.push(cancel);
      const resumed = segmenter.push("A\n");

      expect(text(cancelled[0])).toBe(`\u001b]unfinished${cancel}`);
      expect(resumed.map((unit) => unit.hint.kind)).toEqual([
        "print",
        "forward-line",
      ]);
      expect(segmenter.pendingByteLength).toBe(0);
    },
  );

  it("streams oversized control strings while retaining string state", () => {
    const segmenter = new TerminalOutputSegmenter();
    const payload = `\u001b]${"x".repeat(MAX_OUTPUT_SEGMENT_BYTES)}\u0007`;
    const units = segmenter.push(payload);

    expect(units.length).toBeGreaterThan(1);
    expect(units.every((unit) => unit.hint.kind === "other")).toBe(true);
    expect(textBytes(concatenate(units))).toBe(payload);
    expect(segmenter.pendingByteLength).toBe(0);
  });

  it("bounds malformed CSI metadata as well as its byte buffer", () => {
    const segmenter = new TerminalOutputSegmenter();
    const sequence = `\u001b[${"1".repeat(MAX_OUTPUT_SEGMENT_BYTES + 10)}S`;
    const units = segmenter.push(sequence);

    expect(units.length).toBeGreaterThan(1);
    expect(units.at(-1)?.hint).toEqual({ kind: "other" });
    expect(textBytes(concatenate(units))).toBe(sequence);
  });

  it("isolates an executed C0 control without losing surrounding CSI state", () => {
    const segmenter = new TerminalOutputSegmenter();
    expect(segmenter.push("\u001b[")).toEqual([]);

    const embedded = segmenter.push(Uint8Array.of(0x0a));
    const final = segmenter.push("S");

    expect(embedded.map((unit) => unit.hint.kind)).toEqual([
      "other",
      "forward-line",
    ]);
    expect(final[0]?.hint).toEqual({
      kind: "counted-scroll",
      command: "SU",
      count: 1,
    });
    expect(textBytes(concatenate([...embedded, ...final]))).toBe("\u001b[\nS");
  });

  it("reports autowrap mode changes but rejects private scroll lookalikes", () => {
    const units = new TerminalOutputSegmenter().push(
      "\u001b[?7l\u001b[?7h\u001b[?2S",
    );

    expect(units.map((unit) => unit.hint)).toEqual([
      { kind: "autowrap-mode", enabled: false },
      { kind: "autowrap-mode", enabled: true },
      { kind: "other" },
    ]);
  });

  it("identifies only non-private CSI 3 J as a scrollback clear", () => {
    const units = new TerminalOutputSegmenter().push(
      "\u001b[3J\u001b[03J\u001b[3;9J\u001b[2J\u001b[?3J\u001b[3K",
    );

    expect(units.map((unit) => unit.hint)).toEqual([
      { kind: "clear-scrollback" },
      { kind: "clear-scrollback" },
      { kind: "clear-scrollback" },
      { kind: "other" },
      { kind: "other" },
      { kind: "other" },
    ]);
  });

  it("flushes incomplete UTF-8 and escape input only at end of stream", () => {
    const utf8 = new TerminalOutputSegmenter();
    expect(utf8.push(Uint8Array.of(0xf0, 0x9f))).toEqual([]);
    expect(utf8.finish()[0]).toMatchObject({ hint: { kind: "print" } });

    const escape = new TerminalOutputSegmenter();
    expect(escape.push("\u001b[")).toEqual([]);
    expect(escape.finish()[0]).toMatchObject({ hint: { kind: "other" } });
  });

  it("preserves exact byte order across arbitrary transport cuts", () => {
    const input = encoder.encode(
      "one界\u001b[2S\u001b]title\u001b\\two\n\u001bM🙂",
    );
    const segmenter = new TerminalOutputSegmenter();
    const units: TerminalOutputUnit[] = [];
    const cuts = [1, 2, 5, 3, 8, 1, 13, 2, 21];
    let offset = 0;

    for (const size of cuts) {
      if (offset >= input.length) break;
      units.push(...segmenter.push(input.subarray(offset, offset + size)));
      offset += size;
    }
    units.push(...segmenter.push(input.subarray(offset)), ...segmenter.finish());

    expect(concatenate(units)).toEqual(input);
  });
});

function concatenate(units: readonly TerminalOutputUnit[]): Uint8Array {
  const length = units.reduce((total, unit) => total + unit.bytes.length, 0);
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const unit of units) {
    joined.set(unit.bytes, offset);
    offset += unit.bytes.length;
  }
  return joined;
}

function text(unit: TerminalOutputUnit | undefined): string {
  return unit === undefined ? "" : textBytes(unit.bytes);
}

function textBytes(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
