import { describe, expect, it } from "vitest";
import { cellToText } from "./snapshot.js";

describe("terminal cell text", () => {
  it("turns blank cells into layout-preserving spaces", () => {
    expect(cellToText({ char: 0, fg: 256, bg: 256, flags: 0, width: 1 })).toBe(
      " ",
    );
  });

  it("omits wide-character continuation cells", () => {
    expect(
      cellToText({ char: 0, fg: 256, bg: 256, flags: 0, width: 0 }),
    ).toBe("");
    expect(
      cellToText({ char: 0x754c, fg: 256, bg: 256, flags: 0, width: 2 }),
    ).toBe("界");
  });

  it("replaces invalid code points", () => {
    expect(
      cellToText({ char: 0x11_0000, fg: 256, bg: 256, flags: 0, width: 1 }),
    ).toBe("\ufffd");
  });
});
