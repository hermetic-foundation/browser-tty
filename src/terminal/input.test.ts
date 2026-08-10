import { describe, expect, it } from "vitest";
import { keyToSequence, preparePaste, type KeyStroke } from "./input.js";

const stroke = (key: string, overrides: Partial<KeyStroke> = {}): KeyStroke => ({
  key,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...overrides,
});

describe("terminal keyboard input", () => {
  it("maps ordinary and application cursor keys", () => {
    expect(keyToSequence(stroke("ArrowUp"))).toBe("\u001b[A");
    expect(keyToSequence(stroke("ArrowUp"), true)).toBe("\u001bOA");
    expect(keyToSequence(stroke("Home"), true)).toBe("\u001bOH");
  });

  it("maps control and alt combinations", () => {
    expect(keyToSequence(stroke("c", { ctrlKey: true }))).toBe("\u0003");
    expect(keyToSequence(stroke(" ", { ctrlKey: true }))).toBe("\u0000");
    expect(keyToSequence(stroke("x", { altKey: true }))).toBe("\u001bx");
  });

  it("maps editing and paging keys", () => {
    expect(keyToSequence(stroke("Enter"))).toBe("\r");
    expect(keyToSequence(stroke("Backspace"))).toBe("\u007f");
    expect(keyToSequence(stroke("Tab", { shiftKey: true }))).toBe("\u001b[Z");
    expect(keyToSequence(stroke("Delete"))).toBe("\u001b[3~");
    expect(keyToSequence(stroke("PageDown"))).toBe("\u001b[6~");
  });
});

describe("terminal paste input", () => {
  it("wraps safe bracketed paste and strips escape bytes", () => {
    expect(preparePaste("echo\u001b[201~bad", true)).toBe(
      "\u001b[200~echo[201~bad\u001b[201~",
    );
  });

  it("leaves ordinary paste unchanged", () => {
    expect(preparePaste("first\nsecond", false)).toBe("first\nsecond");
  });
});
