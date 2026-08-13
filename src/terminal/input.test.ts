import type { TerminalCore } from "@wterm/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TerminalInput,
  isAltGraph,
  isPlainInterrupt,
  keyToSequence,
  prepareNativeSelection,
  preparePaste,
  selectionBelongsToTerminal,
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

class FakeDocument extends EventTarget {
  public activeElement: EventTarget | null = null;
  public readonly body = new EventTarget();
  public readonly documentElement = new EventTarget();
  public selection: Selection | null = null;

  public getSelection(): Selection | null {
    return this.selection;
  }
}

class FakePointerElement extends EventTarget {
  public value = "";
  public readonly classList = { add: vi.fn(), remove: vi.fn() };
  public readonly capturedPointers = new Set<number>();
  public readonly containedNodes = new Set<Node>();
  public readonly focus = vi.fn(() => {
    this.ownerDocument.activeElement = this;
    this.dispatchEvent(new Event("focus"));
  });
  public readonly blur = vi.fn(() => {
    this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatchEvent(new Event("blur"));
  });

  public constructor(public readonly ownerDocument: FakeDocument) {
    super();
  }

  public contains(node: Node): boolean {
    return node === (this as unknown as Node) || this.containedNodes.has(node);
  }

  public setPointerCapture(pointerId: number): void {
    this.capturedPointers.add(pointerId);
  }

  public hasPointerCapture(pointerId: number): boolean {
    return this.capturedPointers.has(pointerId);
  }

  public releasePointerCapture(pointerId: number): void {
    this.capturedPointers.delete(pointerId);
  }
}

function pointerEvent(
  type: string,
  overrides: Partial<
    Pick<
      PointerEvent,
      | "altKey"
      | "button"
      | "buttons"
      | "clientX"
      | "clientY"
      | "ctrlKey"
      | "metaKey"
      | "pointerId"
      | "pointerType"
      | "shiftKey"
    >
  > = {},
): PointerEvent {
  const event = new Event(type, { cancelable: true });
  Object.defineProperties(event, {
    altKey: { value: false },
    button: { value: 0 },
    buttons: { value: 0 },
    clientX: { value: 1 },
    clientY: { value: 1 },
    ctrlKey: { value: false },
    metaKey: { value: false },
    pointerId: { value: 1 },
    pointerType: { value: "mouse" },
    shiftKey: { value: false },
    ...Object.fromEntries(
      Object.entries(overrides).map(([key, value]) => [key, { value }]),
    ),
  });
  return event as PointerEvent;
}

function wheelEvent(
  deltaY: number,
  overrides: Partial<
    Pick<
      WheelEvent,
      "altKey" | "clientX" | "clientY" | "ctrlKey" | "metaKey" | "shiftKey"
    >
  > = {},
): WheelEvent {
  const event = new Event("wheel", { cancelable: true });
  Object.defineProperties(event, {
    altKey: { value: false },
    clientX: { value: 6 },
    clientY: { value: 8 },
    ctrlKey: { value: false },
    deltaY: { value: deltaY },
    metaKey: { value: false },
    shiftKey: { value: false },
    ...Object.fromEntries(
      Object.entries(overrides).map(([key, value]) => [key, { value }]),
    ),
  });
  return event as WheelEvent;
}

function keyboardEvent(
  key: string,
  overrides: Partial<
    Pick<
      KeyboardEvent,
      "altKey" | "code" | "ctrlKey" | "metaKey" | "repeat" | "shiftKey"
    >
  > = {},
  type = "keydown",
): KeyboardEvent {
  const event = new Event(type, { cancelable: true });
  Object.defineProperties(event, {
    altKey: { value: false },
    code: { value: key },
    ctrlKey: { value: false },
    isComposing: { value: false },
    key: { value: key },
    metaKey: { value: false },
    repeat: { value: false },
    shiftKey: { value: false },
    ...Object.fromEntries(
      Object.entries(overrides).map(([name, value]) => [name, { value }]),
    ),
  });
  return event as KeyboardEvent;
}

function pointerInputFixture(
  tracking: {
    mode: 0 | 1000 | 1002;
    sgr: boolean;
    focus: boolean;
    keyboardFlags?: number;
  },
) {
  const document = new FakeDocument();
  const root = new FakePointerElement(document);
  const textarea = new FakePointerElement(document);
  const sent: (string | Uint8Array)[] = [];
  const protocol: (string | Uint8Array)[] = [];
  const transmissions: (string | Uint8Array)[] = [];
  const core = {
    cursorKeysApp: () => false,
    focusEvents: () => tracking.focus,
    keyboardEnhancementFlags: () => tracking.keyboardFlags ?? 0,
    getCols: () => 256,
    getRows: () => 200,
    mouseSgr: () => tracking.sgr,
    mouseTracking: () => tracking.mode,
  } as unknown as TerminalCore;
  const input = new TerminalInput(
    root as unknown as HTMLElement,
    textarea as unknown as HTMLTextAreaElement,
    core,
    (data) => {
      sent.push(data);
      transmissions.push(data);
    },
    {
      hitTestCell: (clientX, clientY) => ({
        column: Math.floor(clientX),
        row: Math.floor(clientY),
      }),
      sendProtocol: (data) => {
        protocol.push(data);
        transmissions.push(data);
      },
    },
  );
  return { document, input, protocol, root, sent, textarea, transmissions };
}

afterEach(() => vi.unstubAllGlobals());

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

  it("recognizes only unmodified Ctrl-C as an interrupt fallback", () => {
    expect(isPlainInterrupt(stroke("c", { ctrlKey: true }))).toBe(true);
    expect(
      isPlainInterrupt(stroke("C", { ctrlKey: true, shiftKey: true })),
    ).toBe(false);
    expect(
      isPlainInterrupt(stroke("c", { ctrlKey: true, altKey: true })),
    ).toBe(false);
    expect(isPlainInterrupt(stroke("c", { metaKey: true }))).toBe(false);
  });

  it("maps editing and paging keys", () => {
    expect(keyToSequence(stroke("Enter"))).toBe("\r");
    expect(keyToSequence(stroke("Enter", { shiftKey: true }))).toBe("\r");
    expect(keyToSequence(stroke("Backspace"))).toBe("\u007f");
    expect(keyToSequence(stroke("Tab", { shiftKey: true }))).toBe("\u001b[Z");
    expect(keyToSequence(stroke("Delete"))).toBe("\u001b[3~");
    expect(keyToSequence(stroke("PageDown"))).toBe("\u001b[6~");
  });

  it("repeats an effective Backspace mapped from a non-repeating key", () => {
    vi.useFakeTimers();
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });

    fixture.textarea.dispatchEvent(
      keyboardEvent("Backspace", { code: "CapsLock" }),
    );
    vi.advanceTimersByTime(600);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Backspace", { code: "CapsLock" }, "keyup"),
    );
    vi.advanceTimersByTime(100);

    expect(fixture.sent.length).toBeGreaterThan(2);
    expect(fixture.sent.every((value) => value === "\u007f")).toBe(true);
    const sentAfterRelease = fixture.sent.length;
    vi.advanceTimersByTime(500);
    expect(fixture.sent).toHaveLength(sentAfterRelease);
    fixture.input.destroy();
    vi.useRealTimers();
  });

  it("defers to native repeat events without duplicating them", () => {
    vi.useFakeTimers();
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });

    fixture.textarea.dispatchEvent(
      keyboardEvent("Backspace", { code: "CapsLock" }),
    );
    vi.advanceTimersByTime(400);
    fixture.textarea.dispatchEvent(
      keyboardEvent("CapsLock", { code: "CapsLock", repeat: true }),
    );
    vi.advanceTimersByTime(500);

    expect(fixture.sent).toEqual(["\u007f", "\u007f"]);
    fixture.input.destroy();
    vi.useRealTimers();
  });

  it("leaves native Backspace repetition entirely browser-driven", () => {
    vi.useFakeTimers();
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });

    fixture.textarea.dispatchEvent(
      keyboardEvent("Backspace", { code: "Backspace" }),
    );
    vi.advanceTimersByTime(1_000);

    expect(fixture.sent).toEqual(["\u007f"]);
    fixture.input.destroy();
    vi.useRealTimers();
  });

  it("reports modified Enter after progressive keyboard negotiation", () => {
    expect(
      keyToSequence(stroke("Enter", { shiftKey: true }), false, 7),
    ).toBe("\u001b[13;2u");
    expect(
      keyToSequence(
        stroke("Enter", { repeat: true, shiftKey: true }),
        false,
        7,
      ),
    ).toBe("\u001b[13;2:2u");
    expect(keyToSequence(stroke("Enter"), false, 7)).toBe("\r");
    expect(
      keyToSequence(stroke("Enter", { altKey: true }), false, 7),
    ).toBe("\u001b[13;3u");
  });

  it("uses the core's active progressive keyboard flags", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 7,
    });

    fixture.textarea.dispatchEvent(
      keyboardEvent("Enter", { shiftKey: true }),
    );

    expect(fixture.sent).toEqual(["\u001b[13;2u"]);
    fixture.input.destroy();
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

  it("sends Ctrl-C even while terminal text remains selected", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const selectedNode = {} as Node;
    fixture.root.containedNodes.add(selectedNode);
    fixture.document.selection = {
      anchorNode: selectedNode,
      focusNode: selectedNode,
      isCollapsed: false,
    } as Selection;
    fixture.document.activeElement = fixture.textarea;
    const interrupt = keyboardEvent("c", { ctrlKey: true });

    fixture.textarea.dispatchEvent(interrupt);
    fixture.document.dispatchEvent(interrupt);

    expect(interrupt.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual(["\u0003"]);
    expect(fixture.document.activeElement).toBe(fixture.textarea);
    fixture.input.destroy();
  });

  it("keeps Ctrl-Shift-C distinct from a terminal interrupt", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const copy = keyboardEvent("c", { ctrlKey: true, shiftKey: true });

    fixture.textarea.dispatchEvent(copy);

    expect(copy.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("does not interrupt an unfocused active composition", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const selectedNode = {} as Node;
    fixture.root.containedNodes.add(selectedNode);
    fixture.document.selection = {
      anchorNode: selectedNode,
      focusNode: selectedNode,
      isCollapsed: false,
    } as Selection;
    fixture.document.activeElement = fixture.document.body;
    fixture.textarea.dispatchEvent(new Event("compositionstart"));
    const interrupt = keyboardEvent("c", { ctrlKey: true });

    fixture.document.dispatchEvent(interrupt);

    expect(interrupt.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("captures Ctrl-C after terminal selection moves focus to the page", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: true });
    const anchorNode = {} as Node;
    const focusNode = {} as Node;
    fixture.root.containedNodes.add(anchorNode);
    fixture.root.containedNodes.add(focusNode);
    fixture.document.selection = {
      anchorNode,
      focusNode,
      isCollapsed: false,
    } as Selection;
    fixture.document.activeElement = fixture.document.body;
    const interrupt = keyboardEvent("c", { ctrlKey: true });

    fixture.document.dispatchEvent(interrupt);

    expect(interrupt.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual(["\u0003"]);
    expect(fixture.transmissions).toEqual(["\u001b[I", "\u0003"]);
    expect(fixture.document.activeElement).toBe(fixture.textarea);
    fixture.input.destroy();
  });

  it("does not steal Ctrl-C from an external focused control", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const anchorNode = {} as Node;
    const focusNode = {} as Node;
    fixture.root.containedNodes.add(anchorNode);
    fixture.root.containedNodes.add(focusNode);
    fixture.document.selection = {
      anchorNode,
      focusNode,
      isCollapsed: false,
    } as Selection;
    fixture.document.activeElement = new EventTarget();
    const copy = keyboardEvent("c", { ctrlKey: true });

    fixture.document.dispatchEvent(copy);

    expect(copy.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("stops claiming selected-output Ctrl-C after destruction", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const selectedNode = {} as Node;
    fixture.root.containedNodes.add(selectedNode);
    fixture.document.selection = {
      anchorNode: selectedNode,
      focusNode: selectedNode,
      isCollapsed: false,
    } as Selection;
    fixture.document.activeElement = fixture.document.body;
    fixture.input.destroy();
    const copy = keyboardEvent("c", { ctrlKey: true });

    fixture.document.dispatchEvent(copy);

    expect(copy.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
  });

  it("requires both selection endpoints to belong to the terminal", () => {
    const inside = {} as Node;
    const outside = {} as Node;
    const root = { contains: (node: Node) => node === inside };

    expect(
      selectionBelongsToTerminal(root, {
        anchorNode: inside,
        focusNode: inside,
        isCollapsed: false,
      }),
    ).toBe(true);
    expect(
      selectionBelongsToTerminal(root, {
        anchorNode: inside,
        focusNode: outside,
        isCollapsed: false,
      }),
    ).toBe(false);
  });
});

describe("terminal pointer focus", () => {
  it("focuses only when pointer selection is collapsed", () => {
    expect(shouldFocusAfterPointerUp({ isCollapsed: true })).toBe(true);
    expect(shouldFocusAfterPointerUp({ isCollapsed: false })).toBe(false);
    expect(shouldFocusAfterPointerUp(null)).toBe(true);
  });

  it("seeds an empty native selection at the pointer caret", () => {
    const text = {} as Node;
    const range = { startContainer: text } as Range;
    const addRange = vi.fn();
    const removeAllRanges = vi.fn();
    const root = {
      contains: (node: Node) => node === text,
      ownerDocument: {
        caretRangeFromPoint: () => range,
        defaultView: {
          getSelection: () => ({
            addRange,
            isCollapsed: true,
            rangeCount: 0,
            removeAllRanges,
          }),
        },
      },
    } as unknown as HTMLElement;

    expect(prepareNativeSelection(root, 12, 34)).toBe(true);
    expect(removeAllRanges).toHaveBeenCalledOnce();
    expect(addRange).toHaveBeenCalledWith(range);
  });
});

describe("terminal application mouse input", () => {
  it("never sends secondary clicks to DEC mouse applications", () => {
    const fixture = pointerInputFixture({ mode: 1002, sgr: true, focus: false });
    const down = pointerEvent("pointerdown", {
      button: 2,
      buttons: 2,
      pointerId: 17,
    });

    fixture.root.dispatchEvent(down);

    expect(down.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("reports press and release in mode 1000 but suppresses motion", () => {
    vi.stubGlobal("window", {
      getSelection: () => ({ isCollapsed: true, toString: () => "" }),
    });
    const fixture = pointerInputFixture({ mode: 1000, sgr: true, focus: false });
    const down = pointerEvent("pointerdown", {
      buttons: 1,
      clientX: 5,
      clientY: 7,
    });
    const move = pointerEvent("pointermove", {
      buttons: 1,
      clientX: 11,
      clientY: 8,
    });
    const up = pointerEvent("pointerup", {
      clientX: 11,
      clientY: 8,
    });

    fixture.root.dispatchEvent(down);
    fixture.root.dispatchEvent(move);
    fixture.root.dispatchEvent(up);

    expect(fixture.sent).toEqual([
      "\u001b[<0;5;7M",
      "\u001b[<0;11;8m",
    ]);
    expect(down.defaultPrevented).toBe(true);
    expect(move.defaultPrevented).toBe(true);
    expect(up.defaultPrevented).toBe(true);
    expect(fixture.root.capturedPointers.size).toBe(0);
    fixture.input.destroy();
  });

  it("adds deduplicated held-button motion in mode 1002", () => {
    vi.stubGlobal("window", {
      getSelection: () => ({ isCollapsed: true, toString: () => "" }),
    });
    const fixture = pointerInputFixture({ mode: 1002, sgr: true, focus: false });
    fixture.root.dispatchEvent(
      pointerEvent("pointerdown", { buttons: 1, clientX: 3, clientY: 4 }),
    );
    fixture.root.dispatchEvent(
      pointerEvent("pointermove", { buttons: 1, clientX: 3, clientY: 4 }),
    );
    fixture.root.dispatchEvent(
      pointerEvent("pointermove", { buttons: 1, clientX: 9, clientY: 6 }),
    );
    fixture.root.dispatchEvent(
      pointerEvent("pointerup", { clientX: 9, clientY: 6 }),
    );

    expect(fixture.sent).toEqual([
      "\u001b[<0;3;4M",
      "\u001b[<32;9;6M",
      "\u001b[<0;9;6m",
    ]);
    fixture.input.destroy();
  });

  it("claims active-mode presses that cannot encode a terminal cell", () => {
    const fixture = pointerInputFixture({ mode: 1000, sgr: true, focus: false });
    const down = pointerEvent("pointerdown", {
      buttons: 1,
      clientX: 0,
      clientY: 0,
    });

    fixture.root.dispatchEvent(down);

    expect(down.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual([]);
    expect(fixture.root.capturedPointers.size).toBe(0);
    fixture.input.destroy();
  });

  it("can release a captured pointer before its grid is resized", () => {
    const fixture = pointerInputFixture({ mode: 1002, sgr: true, focus: false });
    fixture.root.dispatchEvent(
      pointerEvent("pointerdown", { buttons: 1, clientX: 200, clientY: 150 }),
    );

    fixture.input.releaseActivePointer();

    expect(fixture.sent).toEqual([
      "\u001b[<0;200;150M",
      "\u001b[<0;200;150m",
    ]);
    expect(fixture.root.capturedPointers.size).toBe(0);
    fixture.input.destroy();
  });

  it("keeps Shift pointer gestures native", () => {
    const fixture = pointerInputFixture({ mode: 1002, sgr: true, focus: false });
    const down = pointerEvent("pointerdown", {
      buttons: 1,
      clientX: 3,
      clientY: 4,
      shiftKey: true,
    });
    const up = pointerEvent("pointerup", {
      clientX: 9,
      clientY: 6,
      shiftKey: true,
    });

    fixture.root.dispatchEvent(down);
    fixture.root.dispatchEvent(up);

    expect(down.defaultPrevented).toBe(false);
    expect(up.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
    expect(fixture.root.capturedPointers.size).toBe(0);
    expect(fixture.textarea.focus).not.toHaveBeenCalled();
    fixture.input.destroy();
  });

  it("claims application wheel events and lets Shift wheel fall through", () => {
    const fixture = pointerInputFixture({ mode: 1000, sgr: true, focus: false });
    const up = wheelEvent(-120);
    const down = wheelEvent(120);
    const shifted = wheelEvent(-120, { shiftKey: true });

    expect(fixture.input.handleWheel(up)).toBe(true);
    expect(fixture.input.handleWheel(down)).toBe(true);
    expect(fixture.input.handleWheel(shifted)).toBe(false);

    expect(fixture.sent).toEqual([
      "\u001b[<64;6;8M",
      "\u001b[<65;6;8M",
    ]);
    expect(up.defaultPrevented).toBe(true);
    expect(down.defaultPrevented).toBe(true);
    expect(shifted.defaultPrevented).toBe(false);
    fixture.input.destroy();
  });

  it("releases legacy capture at the last encodable cell", () => {
    vi.stubGlobal("window", {
      getSelection: () => ({ isCollapsed: true, toString: () => "" }),
    });
    const fixture = pointerInputFixture({ mode: 1002, sgr: false, focus: false });
    fixture.root.dispatchEvent(
      pointerEvent("pointerdown", { buttons: 1, clientX: 96, clientY: 1 }),
    );
    fixture.root.dispatchEvent(
      pointerEvent("pointermove", { buttons: 1, clientX: 224, clientY: 1 }),
    );
    fixture.root.dispatchEvent(
      pointerEvent("pointerup", { clientX: 224, clientY: 1 }),
    );

    expect(fixture.sent).toEqual([
      Uint8Array.of(0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x21),
      Uint8Array.of(0x1b, 0x5b, 0x4d, 0x23, 0x80, 0x21),
    ]);
    fixture.input.destroy();
  });
});

describe("terminal application focus input", () => {
  it("reports real focus transitions through the protocol-only path", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: true, focus: true });

    fixture.textarea.dispatchEvent(new Event("focus"));
    fixture.textarea.dispatchEvent(new Event("focus"));
    fixture.textarea.dispatchEvent(new Event("blur"));
    fixture.textarea.dispatchEvent(new Event("blur"));

    expect(fixture.protocol).toEqual(["\u001b[I", "\u001b[O"]);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });
});

describe("terminal composed input", () => {
  it("commits composition once through the final input event", () => {
    const document = new FakeDocument();
    const root = new FakePointerElement(document);
    const textarea = new FakePointerElement(document);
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
