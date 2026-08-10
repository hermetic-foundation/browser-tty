import type { TerminalCore } from "@wterm/core";
import { describe, expect, it, vi } from "vitest";
import {
  TerminalInput,
  isAltGraph,
  keyToSequence,
  preparePaste,
  shouldFocusAfterPointerUp,
  type KeyStroke,
} from "./input.js";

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

  it("leaves AltGraph text to the browser input event", () => {
    const altGraph = stroke("@", {
      altKey: true,
      ctrlKey: true,
      getModifierState: (modifier) => modifier === "AltGraph",
    });

    expect(isAltGraph(altGraph)).toBe(true);
    expect(keyToSequence(altGraph)).toBeUndefined();
  });
});

describe("terminal pointer focus", () => {
  it("focuses only when pointer selection is collapsed", () => {
    expect(shouldFocusAfterPointerUp({ isCollapsed: true })).toBe(true);
    expect(shouldFocusAfterPointerUp({ isCollapsed: false })).toBe(false);
    expect(shouldFocusAfterPointerUp(null)).toBe(true);
  });
});

describe("terminal composed input", () => {
  it("commits composition once through the final input event", () => {
    class FakeElement extends EventTarget {
      public value = "";
      public readonly classList = { add: vi.fn(), remove: vi.fn() };
      public readonly focus = vi.fn();
    }

    const root = new FakeElement();
    const textarea = new FakeElement();
    const send = vi.fn();
    const input = new TerminalInput(
      root as unknown as HTMLElement,
      textarea as unknown as HTMLTextAreaElement,
      {} as TerminalCore,
      send,
    );
    const dispatchInput = (isComposing: boolean) => {
      const event = new Event("input");
      Object.defineProperty(event, "isComposing", { value: isComposing });
      textarea.dispatchEvent(event);
    };

    textarea.value = "界";
    textarea.dispatchEvent(new Event("compositionstart"));
    dispatchInput(true);
    textarea.dispatchEvent(new Event("compositionend"));
    expect(send).not.toHaveBeenCalled();

    dispatchInput(false);
    dispatchInput(false);
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith("界");
    expect(textarea.value).toBe("");
    input.destroy();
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
