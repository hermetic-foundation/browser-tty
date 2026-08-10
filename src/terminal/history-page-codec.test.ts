import { describe, expect, it } from "vitest";

import type { TerminalHistoryRow } from "./history-row.js";
import {
  decodeHistoryPage,
  encodeHistoryPage,
  MAX_HISTORY_PAGE_ROWS,
  MAX_HISTORY_ROW_CELLS,
} from "./history-page-codec.js";

describe("history page codec", () => {
  it("round-trips every cell field and preserves optional-field presence", () => {
    const rows: TerminalHistoryRow[] = [
      { cells: [], lineLength: 0 },
      {
        lineLength: 3,
        cells: [
          { char: 0, fg: 256, bg: 256, flags: 0 },
          {
            char: 0x1f680,
            fg: 0xffff_ffff,
            bg: 17,
            flags: 0x81,
            width: 0,
            fgRgb: 0,
            bgRgb: 0xff_8040,
          },
          {
            char: 0x754c,
            fg: 2,
            bg: 3,
            flags: 4,
            width: 2,
            fgRgb: 0x12_3456,
          },
        ],
      },
      // The format stores semantic line length separately from encoded cells.
      { cells: [{ char: 65, fg: 1, bg: 2, flags: 3, width: 1 }], lineLength: 9 },
    ];

    const encoded = encodeHistoryPage(rows);

    expect(encoded).toBeInstanceOf(ArrayBuffer);
    expect(decodeHistoryPage(encoded)).toEqual(rows);
    expect("width" in decodeHistoryPage(encoded)[1]!.cells[0]!).toBe(false);
  });

  it("encodes ordinary cells compactly", () => {
    const rows: TerminalHistoryRow[] = [
      {
        cells: Array.from({ length: 80 }, () => ({
          char: 65,
          fg: 7,
          bg: 0,
          flags: 0,
          width: 1,
        })),
        lineLength: 80,
      },
    ];

    expect(encodeHistoryPage(rows).byteLength).toBeLessThan(600);
  });

  it("rejects truncated pages and trailing data", () => {
    const encoded = encodeHistoryPage([
      {
        cells: [
          {
            char: 0x1f680,
            fg: 256,
            bg: 256,
            flags: 1,
            width: 2,
            fgRgb: 0xab_cdef,
          },
        ],
        lineLength: 1,
      },
    ]);

    for (let length = 0; length < encoded.byteLength; length += 1) {
      expect(() => decodeHistoryPage(encoded.slice(0, length))).toThrow();
    }

    const withTrailingByte = new Uint8Array(encoded.byteLength + 1);
    withTrailingByte.set(new Uint8Array(encoded));
    expect(() => decodeHistoryPage(withTrailingByte.buffer)).toThrow(/trailing/);
  });

  it("rejects invalid magic, versions, field bits, and uint encodings", () => {
    const empty = new Uint8Array(encodeHistoryPage([]));

    const badMagic = empty.slice();
    badMagic[0] = 0xbd;
    expect(() => decodeHistoryPage(badMagic.buffer)).toThrow(/magic/);

    const badVersion = empty.slice();
    badVersion[4] = 2;
    expect(() => decodeHistoryPage(badVersion.buffer)).toThrow(/version 2/);

    // Header, one row, line length 1, one cell, then an unknown cell field bit.
    const badFields = Uint8Array.from([
      0x42, 0x54, 0x48, 0x50, 1, 1, 1, 1, 0x80,
    ]);
    expect(() => decodeHistoryPage(badFields.buffer)).toThrow(/unknown field/);

    const overflowingRowCount = Uint8Array.from([
      0x42, 0x54, 0x48, 0x50, 1, 0xff, 0xff, 0xff, 0xff, 0x1f,
    ]);
    expect(() => decodeHistoryPage(overflowingRowCount.buffer)).toThrow(
      /unsigned 32-bit/,
    );

    const unterminatedRowCount = Uint8Array.from([
      0x42, 0x54, 0x48, 0x50, 1, 0x80, 0x80, 0x80, 0x80, 0x80,
    ]);
    expect(() => decodeHistoryPage(unterminatedRowCount.buffer)).toThrow(
      /invalid unsigned integer encoding/,
    );
  });

  it("enforces row and cell safety limits while encoding", () => {
    const emptyRow: TerminalHistoryRow = { cells: [], lineLength: 0 };
    expect(() =>
      encodeHistoryPage(
        Array.from({ length: MAX_HISTORY_PAGE_ROWS + 1 }, () => emptyRow),
      ),
    ).toThrow(/maximum/);

    expect(() =>
      encodeHistoryPage([
        {
          cells: Array.from({ length: MAX_HISTORY_ROW_CELLS + 1 }, () => ({
            char: 0,
            fg: 0,
            bg: 0,
            flags: 0,
          })),
          lineLength: 0,
        },
      ]),
    ).toThrow(/maximum/);

    expect(() =>
      encodeHistoryPage([
        {
          cells: [{ char: -1, fg: 0, bg: 0, flags: 0 }],
          lineLength: 1,
        },
      ]),
    ).toThrow(/character/);

    expect(() =>
      encodeHistoryPage([
        {
          cells: [
            { char: 65, fg: 0, bg: 0, flags: 0, fgRgb: 0x1_000000 },
          ],
          lineLength: 1,
        },
      ]),
    ).toThrow(/foreground RGB/);
  });
});
