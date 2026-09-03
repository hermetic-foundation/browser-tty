import type { TerminalCore } from "@wterm/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TerminalInput,
  hasShortcutModifier,
  isAltGraph,
  isPassthroughToggle,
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

function clipboardEvent(
  type: "copy" | "paste",
  clipboardData: {
    readonly getData?: (format: string) => string;
    readonly items?: readonly Partial<DataTransferItem>[];
    readonly setData?: (format: string, data: string) => void;
  },
  target?: EventTarget,
): ClipboardEvent {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    clipboardData: { value: clipboardData },
    ...(target === undefined
      ? {}
      : { composedPath: { value: () => [target] } }),
  });
  return event as ClipboardEvent;
}

function pointerInputFixture(
  tracking: {
    mode: 0 | 1000 | 1002;
    sgr: boolean;
    focus: boolean;
    keyboardFlags?: number;
    ownedKeyboardRoot?: boolean;
    onPassthroughModeChange?: (active: boolean) => void;
    paste?: (text: string, images: readonly Blob[]) => Promise<void> | void;
  },
) {
  const document = new FakeDocument();
  const root = new FakePointerElement(document);
  const textarea = new FakePointerElement(document);
  const ownedKeyboardRoot = new FakePointerElement(document);
  const sent: (string | Uint8Array)[] = [];
  const protocol: (string | Uint8Array)[] = [];
  const transmissions: (string | Uint8Array)[] = [];
  const core = {
    bracketedPaste: () => false,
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
      ...(tracking.ownedKeyboardRoot
        ? {
            ownedKeyboardRoots: [
              ownedKeyboardRoot as unknown as HTMLElement,
            ],
          }
        : {}),
      ...(tracking.onPassthroughModeChange === undefined
        ? {}
        : {
            onPassthroughModeChange: tracking.onPassthroughModeChange,
          }),
      ...(tracking.paste === undefined ? {} : { paste: tracking.paste }),
    },
  );
  return {
    document,
    input,
    ownedKeyboardRoot,
    protocol,
    root,
    sent,
    textarea,
    transmissions,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("terminal keyboard input", () => {
  it("maps ordinary and application cursor keys", () => {
    expect(keyToSequence(stroke("ArrowUp"))).toBe("\u001b[A");
    expect(keyToSequence(stroke("ArrowUp"), true)).toBe("\u001bOA");
    expect(keyToSequence(stroke("Home"), true)).toBe("\u001bOH");
  });

  it("uses legacy Ctrl and Alt mappings while preserving Super", () => {
    expect(keyToSequence(stroke("c", { ctrlKey: true }))).toBe("\u0003");
    expect(keyToSequence(stroke(" ", { ctrlKey: true }))).toBe("\u0000");
    expect(keyToSequence(stroke("1", { ctrlKey: true }))).toBe("1");
    expect(keyToSequence(stroke("2", { ctrlKey: true }))).toBe("\u0000");
    expect(keyToSequence(stroke(";", { ctrlKey: true }))).toBe(";");
    expect(keyToSequence(stroke("x", { altKey: true }))).toBe("\u001bx");
    expect(keyToSequence(stroke("x", { metaKey: true }))).toBe(
      "\u001b[120;9u",
    );
    expect(
      keyToSequence(stroke("c", { ctrlKey: true, altKey: true })),
    ).toBe("\u001b\u0003");
    expect(
      keyToSequence(stroke(" ", { ctrlKey: true, shiftKey: true })),
    ).toBe("\u0000");
    expect(
      keyToSequence(
        stroke(" ", { altKey: true, ctrlKey: true, shiftKey: true }),
      ),
    ).toBe("\u001b\u0000");
  });

  it("recognizes shortcut modifiers and only the exact passthrough toggle", () => {
    expect(hasShortcutModifier(stroke("c", { ctrlKey: true }))).toBe(true);
    expect(hasShortcutModifier(stroke("x", { altKey: true }))).toBe(true);
    expect(hasShortcutModifier(stroke("x", { metaKey: true }))).toBe(true);
    expect(hasShortcutModifier(stroke("X", { shiftKey: true }))).toBe(false);
    expect(
      isPassthroughToggle(
        stroke("P", { altKey: true, ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(true);
    expect(
      isPassthroughToggle(
        stroke("P", {
          altKey: true,
          ctrlKey: true,
          metaKey: true,
          shiftKey: true,
        }),
      ),
    ).toBe(false);
    expect(
      isPassthroughToggle(
        stroke("P", {
          altKey: true,
          ctrlKey: true,
          shiftKey: true,
          getModifierState: (modifier) => modifier === "AltGraph",
        }),
      ),
    ).toBe(false);
  });

  it("maps editing and paging keys", () => {
    expect(keyToSequence(stroke("Enter"))).toBe("\r");
    expect(keyToSequence(stroke("Enter", { shiftKey: true }))).toBe("\r");
    expect(keyToSequence(stroke("Backspace"))).toBe("\u007f");
    expect(keyToSequence(stroke("Backspace", { ctrlKey: true }))).toBe(
      "\u0008",
    );
    expect(keyToSequence(stroke("Tab", { shiftKey: true }))).toBe("\u001b[Z");
    expect(
      keyToSequence(stroke("Tab", { ctrlKey: true, shiftKey: true })),
    ).toBe("\u001b[9;6u");
    expect(keyToSequence(stroke("Delete"))).toBe("\u001b[3~");
    expect(keyToSequence(stroke("PageDown"))).toBe("\u001b[6~");
  });

  it("encodes modified functional keys with canonical CSI parameters", () => {
    expect(keyToSequence(stroke("ArrowLeft", { ctrlKey: true }))).toBe(
      "\u001b[1;5D",
    );
    expect(
      keyToSequence(stroke("ArrowLeft", { altKey: true }), true),
    ).toBe("\u001b[1;3D");
    expect(keyToSequence(stroke("Home", { metaKey: true }))).toBe(
      "\u001b[1;9H",
    );
    expect(keyToSequence(stroke("F3", { ctrlKey: true }))).toBe(
      "\u001b[13;5~",
    );
    expect(keyToSequence(stroke("F5", { shiftKey: true }))).toBe(
      "\u001b[15;2~",
    );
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

  it("disambiguates modified ASCII keys after keyboard negotiation", () => {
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
    expect(keyToSequence(stroke("Escape"), false, 1)).toBe("\u001b[27u");
    expect(
      keyToSequence(stroke("Backspace", { ctrlKey: true }), false, 7),
    ).toBe("\u0008");
    expect(keyToSequence(stroke("Tab", { altKey: true }), false, 7)).toBe(
      "\u001b\t",
    );
    expect(
      keyToSequence(
        stroke("Tab", { ctrlKey: true, shiftKey: true }),
        false,
        7,
      ),
    ).toBe("\u001b[9;6u");
    expect(keyToSequence(stroke("c", { ctrlKey: true }), false, 7)).toBe(
      "\u001b[99;5u",
    );
    expect(keyToSequence(stroke("x", { altKey: true }), false, 7)).toBe(
      "\u001b[120;3u",
    );
    expect(
      keyToSequence(
        stroke("c", { altKey: true, ctrlKey: true }),
        false,
        7,
      ),
    ).toBe("\u001b[99;7u");
    expect(keyToSequence(stroke("1", { ctrlKey: true }), false, 7)).toBe(
      "\u001b[49;5u",
    );
    expect(keyToSequence(stroke(";", { ctrlKey: true }), false, 7)).toBe(
      "\u001b[59;5u",
    );
  });

  it("reports repeat event types for enhanced text and functional keys", () => {
    expect(
      keyToSequence(
        stroke("c", { ctrlKey: true, repeat: true }),
        false,
        3,
      ),
    ).toBe("\u001b[99;5:2u");
    expect(
      keyToSequence(
        stroke("ArrowLeft", { ctrlKey: true, repeat: true }),
        false,
        2,
      ),
    ).toBe("\u001b[1;5:2D");
    expect(
      keyToSequence(stroke("ArrowUp", { repeat: true }), false, 2),
    ).toBe("\u001b[1;1:2A");
    expect(
      keyToSequence(stroke("Escape", { repeat: true }), false, 2),
    ).toBe("\u001b[27;1:2u");
  });

  it("reports releases only for protocol-owned event-capable keys", () => {
    expect(
      keyToSequence(stroke("ArrowLeft"), false, 2, "release"),
    ).toBe("\u001b[1;1:3D");
    expect(
      keyToSequence(stroke("Escape"), false, 2, "release"),
    ).toBe("\u001b[27;1:3u");
    expect(
      keyToSequence(stroke("c", { ctrlKey: true }), false, 2, "release"),
    ).toBe("\u001b[99;5:3u");
    expect(keyToSequence(stroke("a"), false, 2, "release")).toBeUndefined();
    expect(
      keyToSequence(stroke("Enter"), false, 2, "release"),
    ).toBeUndefined();
    expect(
      keyToSequence(stroke("Enter"), false, 10, "release"),
    ).toBe("\u001b[13;1:3u");
    expect(
      keyToSequence(stroke("ArrowLeft"), false, 0, "release"),
    ).toBeUndefined();
  });

  it("encodes report-all keys, modifiers, locks, and keypad identity", () => {
    expect(keyToSequence(stroke("a"), false, 8)).toBe("\u001b[97u");
    expect(
      keyToSequence(stroke("A", { code: "KeyA", shiftKey: true }), false, 8),
    ).toBe("\u001b[97;2u");
    expect(keyToSequence(stroke("Enter"), false, 8)).toBe("\u001b[13u");
    expect(keyToSequence(stroke("ArrowUp"), false, 8)).toBe(
      "\u001b[1;1A",
    );
    expect(keyToSequence(stroke("Insert"), false, 8)).toBe(
      "\u001b[2;1~",
    );
    expect(keyToSequence(stroke("F1"), false, 8)).toBe(
      "\u001b[1;1P",
    );
    expect(keyToSequence(stroke("F3"), false, 8)).toBe(
      "\u001b[13;1~",
    );
    expect(
      keyToSequence(
        stroke("Control", { code: "ControlLeft", ctrlKey: true }),
        false,
        8,
      ),
    ).toBe("\u001b[57442;5u");
    expect(
      keyToSequence(
        stroke("Control", { code: "ControlLeft" }),
        false,
        10,
        "release",
      ),
    ).toBe("\u001b[57442;1:3u");
    expect(
      keyToSequence(
        stroke("CapsLock", {
          code: "CapsLock",
          getModifierState: (modifier) => modifier === "CapsLock",
        }),
        false,
        8,
      ),
    ).toBe("\u001b[57358;65u");
    expect(
      keyToSequence(stroke("1", { code: "Numpad1" }), false, 1),
    ).toBe("\u001b[57400u");
    expect(
      keyToSequence(stroke("End", { code: "Numpad1" }), false, 1),
    ).toBe("\u001b[57424u");
    expect(
      keyToSequence(stroke("ArrowUp", { code: "Numpad8" }), false, 1),
    ).toBe("\u001b[57419u");
    expect(
      keyToSequence(stroke("Insert", { code: "Numpad0" }), false, 1),
    ).toBe("\u001b[57425u");
    expect(
      keyToSequence(stroke("Delete", { code: "NumpadDecimal" }), false, 1),
    ).toBe("\u001b[57426u");
    expect(
      keyToSequence(stroke("Clear", { code: "Numpad5" }), false, 1),
    ).toBe("\u001b[57427u");
    expect(
      keyToSequence(stroke("ContextMenu", { ctrlKey: true }), false, 8),
    ).toBe("\u001b[57363;5u");
    expect(
      keyToSequence(
        stroke("ArrowUp", {
          getModifierState: (modifier) => modifier === "NumLock",
        }),
        false,
        8,
      ),
    ).toBe("\u001b[1;129A");
  });

  it("reports associated text only with report-all and never on release", () => {
    expect(keyToSequence(stroke("a"), false, 24)).toBe(
      "\u001b[97;;97u",
    );
    expect(
      keyToSequence(
        stroke("A", { code: "KeyA", shiftKey: true }),
        false,
        24,
      ),
    ).toBe("\u001b[97;2;65u");
    expect(
      keyToSequence(stroke("a", { repeat: true }), false, 26),
    ).toBe("\u001b[97;1:2;97u");
    expect(
      keyToSequence(stroke("a"), false, 26, "release"),
    ).toBe("\u001b[97;1:3u");
    expect(
      keyToSequence(stroke("c", { ctrlKey: true }), false, 24),
    ).toBe("\u001b[99;5u");
    expect(
      keyToSequence(stroke("a", { code: "KeyA", metaKey: true }), false, 24),
    ).toBe("\u001b[97;9u");
    expect(
      keyToSequence(stroke("x", { altKey: true, code: "KeyX" }), false, 24),
    ).toBe("\u001b[120;3u");
    expect(
      keyToSequence(stroke("1", { code: "Numpad1" }), false, 24),
    ).toBe("\u001b[57400;;49u");
    expect(
      keyToSequence(stroke("End", { code: "Numpad1" }), false, 24),
    ).toBe("\u001b[57424u");
    expect(
      keyToSequence(stroke("Clear", { code: "Numpad5" }), false, 24),
    ).toBe("\u001b[57427u");
    expect(
      keyToSequence(stroke("Clear", { code: "Numpad5" }), false, 0),
    ).toBe("\u001b[E");
    expect(
      keyToSequence(stroke("Clear", { code: "Numpad5" }), true, 0),
    ).toBe("\u001bOE");
    expect(
      keyToSequence(
        stroke("Clear", { code: "Numpad5", ctrlKey: true }),
        false,
        0,
      ),
    ).toBe("\u001b[1;5E");
    expect(keyToSequence(stroke("a"), false, 16)).toBe("a");
    expect(
      keyToSequence(stroke("Dead", { code: "KeyE" }), false, 24),
    ).toBeUndefined();
  });

  it("encodes browser-delivered extended functional keys", () => {
    expect(
      keyToSequence(stroke("F13", { ctrlKey: true })),
    ).toBe("\u001b[57376;5u");
    expect(
      keyToSequence(stroke("Pause", { altKey: true })),
    ).toBe("\u001b[57362;3u");
    expect(keyToSequence(stroke("PrintScreen"))).toBe("\u001b[57361u");
    expect(
      keyToSequence(stroke("MediaTrackNext", { metaKey: true })),
    ).toBe("\u001b[57435;9u");
  });

  it("keeps lock state off text shortcuts unless report-all is active", () => {
    expect(
      keyToSequence(
        stroke("c", {
          ctrlKey: true,
          getModifierState: (modifier) => modifier === "CapsLock",
        }),
        false,
        1,
      ),
    ).toBe("\u001b[99;5u");
    expect(
      keyToSequence(
        stroke("A", {
          shiftKey: true,
          getModifierState: (modifier) => modifier === "CapsLock",
        }),
        false,
        1,
      ),
    ).toBe("A");
    expect(
      keyToSequence(
        stroke("F13", {
          ctrlKey: true,
          getModifierState: (modifier) => modifier === "CapsLock",
        }),
        false,
        1,
      ),
    ).toBe("\u001b[57376;69u");
    expect(
      keyToSequence(
        stroke("ArrowUp", {
          getModifierState: (modifier) => modifier === "CapsLock",
        }),
        false,
        1,
      ),
    ).toBe("\u001b[1;65A");
    for (const [key, expected] of [
      ["Enter", "\r"],
      ["Backspace", "\u007f"],
      ["Tab", "\t"],
    ] as const) {
      expect(
        keyToSequence(
          stroke(key, {
            getModifierState: (modifier) => modifier === "CapsLock",
          }),
          false,
          1,
        ),
      ).toBe(expected);
    }
    expect(
      keyToSequence(
        stroke("ArrowUp", {
          ctrlKey: true,
          getModifierState: (modifier) => modifier === "CapsLock",
        }),
        false,
        0,
      ),
    ).toBe("\u001b[1;5A");
    expect(
      keyToSequence(
        stroke("ArrowUp", {
          getModifierState: (modifier) => modifier === "CapsLock",
        }),
        false,
        4,
      ),
    ).toBe("\u001b[A");
    expect(
      keyToSequence(
        stroke("ArrowUp", {
          getModifierState: (modifier) => modifier === "CapsLock",
        }),
        false,
        2,
      ),
    ).toBe("\u001b[1;65A");
    expect(
      keyToSequence(
        stroke("ArrowUp", {
          getModifierState: (modifier) => modifier === "CapsLock",
        }),
        false,
        2,
        "release",
      ),
    ).toBe("\u001b[1;65:3A");
  });

  it("reports shifted and PC-101 alternate keys when browser data permits", () => {
    expect(
      keyToSequence(
        stroke("C", {
          code: "KeyC",
          ctrlKey: true,
          shiftKey: true,
        }),
        false,
        5,
      ),
    ).toBe("\u001b[99:67;6u");
    expect(
      keyToSequence(
        stroke("с", { code: "KeyC", ctrlKey: true }),
        false,
        5,
      ),
    ).toBe("\u001b[1089::99;5u");
    expect(
      keyToSequence(
        stroke("+", {
          code: "Equal",
          ctrlKey: true,
          shiftKey: true,
        }),
        false,
        5,
      ),
    ).toBe("\u001b[61:43;6u");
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

  it("pairs forwarded key presses with release reports", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    const press = keyboardEvent("a", { code: "KeyA" });
    const release = keyboardEvent("a", { code: "KeyA" }, "keyup");

    fixture.textarea.dispatchEvent(press);
    fixture.textarea.dispatchEvent(release);

    expect(press.defaultPrevented).toBe(true);
    expect(release.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual(["\u001b[97u", "\u001b[97;1:3u"]);
    fixture.input.destroy();
  });

  it("releases passthrough keys after a deterministic mode switch", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 3,
    });
    fixture.input.setPassthroughMode(true);
    const press = keyboardEvent("x", { code: "KeyX", ctrlKey: true });
    fixture.textarea.dispatchEvent(press);
    fixture.input.setPassthroughMode(false);
    const release = keyboardEvent(
      "x",
      { code: "KeyX", ctrlKey: true },
      "keyup",
    );
    fixture.textarea.dispatchEvent(release);

    expect(fixture.sent).toEqual([
      "\u001b[120;5u",
      "\u001b[120;5:3u",
    ]);
    expect(release.defaultPrevented).toBe(true);
    fixture.input.destroy();
  });

  it("does not resurrect a released modifier after leaving passthrough", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 3,
    });
    fixture.input.setPassthroughMode(true);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("x", { code: "KeyX", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft" }, "keyup"),
    );
    fixture.input.setPassthroughMode(false);
    fixture.textarea.dispatchEvent(
      keyboardEvent("x", { code: "KeyX" }, "keyup"),
    );

    expect(fixture.sent).toEqual([
      "\u001b[120;5u",
      "\u001b[120;1:3u",
    ]);
    fixture.input.destroy();
  });

  it("never leaks releases for browser-owned shortcuts or the toggle", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    const browserPress = keyboardEvent("c", {
      code: "KeyC",
      ctrlKey: true,
    });
    const browserRelease = keyboardEvent(
      "c",
      { code: "KeyC", ctrlKey: true },
      "keyup",
    );
    fixture.textarea.dispatchEvent(browserPress);
    fixture.textarea.dispatchEvent(browserRelease);

    const togglePress = keyboardEvent("P", {
      altKey: true,
      code: "KeyP",
      ctrlKey: true,
      shiftKey: true,
    });
    const toggleRelease = keyboardEvent(
      "P",
      {
        altKey: true,
        code: "KeyP",
        ctrlKey: true,
        shiftKey: true,
      },
      "keyup",
    );
    fixture.textarea.dispatchEvent(togglePress);
    fixture.textarea.dispatchEvent(toggleRelease);

    expect(browserPress.defaultPrevented).toBe(false);
    expect(browserRelease.defaultPrevented).toBe(false);
    expect(togglePress.defaultPrevented).toBe(true);
    expect(toggleRelease.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("drops a buffered Shift when a browser-owned shortcut begins", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    const shiftDown = keyboardEvent("Shift", {
      code: "ShiftLeft",
      shiftKey: true,
    });
    const controlDown = keyboardEvent("Control", {
      code: "ControlLeft",
      ctrlKey: true,
      shiftKey: true,
    });
    const copyDown = keyboardEvent("C", {
      code: "KeyC",
      ctrlKey: true,
      shiftKey: true,
    });

    fixture.textarea.dispatchEvent(shiftDown);
    fixture.textarea.dispatchEvent(controlDown);
    fixture.textarea.dispatchEvent(copyDown);
    fixture.textarea.dispatchEvent(
      keyboardEvent(
        "C",
        { code: "KeyC", ctrlKey: true, shiftKey: true },
        "keyup",
      ),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent(
        "Control",
        { code: "ControlLeft", shiftKey: true },
        "keyup",
      ),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("Shift", { code: "ShiftLeft" }, "keyup"),
    );

    expect(shiftDown.defaultPrevented).toBe(true);
    expect(controlDown.defaultPrevented).toBe(false);
    expect(copyDown.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("reports modifier press and release when report-all is active", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    fixture.input.setPassthroughMode(true);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft" }, "keyup"),
    );

    expect(fixture.sent).toEqual([
      "\u001b[57442;5u",
      "\u001b[57442;1:3u",
    ]);
    fixture.input.destroy();
  });

  it("flushes buffered modifiers before an ordinary report-all chord", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    fixture.input.setPassthroughMode(true);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", {
        code: "ControlLeft",
        ctrlKey: true,
        repeat: true,
      }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("x", { code: "KeyX", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent(
        "x",
        { code: "KeyX", ctrlKey: true },
        "keyup",
      ),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft" }, "keyup"),
    );

    expect(fixture.sent).toEqual([
      "\u001b[57442;5u",
      "\u001b[57442;5:2u",
      "\u001b[120;5u",
      "\u001b[120;5:3u",
      "\u001b[57442;1:3u",
    ]);
    fixture.input.destroy();
  });

  it("preserves multi-modifier press order before the first release", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    fixture.input.setPassthroughMode(true);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("Alt", {
        altKey: true,
        code: "AltLeft",
        ctrlKey: true,
      }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent(
        "Alt",
        { code: "AltLeft", ctrlKey: true },
        "keyup",
      ),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft" }, "keyup"),
    );

    expect(fixture.sent).toEqual([
      "\u001b[57442;5u",
      "\u001b[57443;7u",
      "\u001b[57443;5:3u",
      "\u001b[57442;1:3u",
    ]);
    fixture.input.destroy();
  });

  it("suppresses the entire passthrough toggle chord in report-all mode", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    fixture.input.setPassthroughMode(true);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("Alt", {
        altKey: true,
        code: "AltLeft",
        ctrlKey: true,
      }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("Shift", {
        altKey: true,
        code: "ShiftLeft",
        ctrlKey: true,
        shiftKey: true,
      }),
    );
    const toggle = keyboardEvent("P", {
      altKey: true,
      code: "KeyP",
      ctrlKey: true,
      shiftKey: true,
    });
    fixture.textarea.dispatchEvent(toggle);
    const shiftRelease = keyboardEvent(
      "Shift",
      { altKey: true, code: "ShiftLeft", ctrlKey: true },
      "keyup",
    );
    const altRelease = keyboardEvent(
      "Alt",
      { code: "AltLeft", ctrlKey: true },
      "keyup",
    );
    fixture.textarea.dispatchEvent(shiftRelease);
    fixture.textarea.dispatchEvent(altRelease);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft" }, "keyup"),
    );

    expect(toggle.defaultPrevented).toBe(true);
    expect(shiftRelease.defaultPrevented).toBe(true);
    expect(altRelease.defaultPrevented).toBe(true);
    expect(fixture.input.isPassthroughMode()).toBe(false);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("drops unreported modifier presses when terminal focus is lost", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    fixture.input.setPassthroughMode(true);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(new Event("blur"));
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft" }, "keyup"),
    );

    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("releases forwarded keys in reverse order when terminal focus is lost", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    fixture.input.setPassthroughMode(true);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Control", { code: "ControlLeft", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(
      keyboardEvent("x", { code: "KeyX", ctrlKey: true }),
    );
    fixture.textarea.dispatchEvent(new Event("blur"));
    const lateRelease = keyboardEvent(
      "x",
      { code: "KeyX", ctrlKey: true },
      "keyup",
    );
    fixture.textarea.dispatchEvent(lateRelease);

    expect(fixture.sent).toEqual([
      "\u001b[57442;5u",
      "\u001b[120;5u",
      "\u001b[120;5:3u",
      "\u001b[57442;1:3u",
    ]);
    expect(lateRelease.defaultPrevented).toBe(false);
    fixture.input.destroy();
  });

  it("keeps browser-owned modifiers out of an earlier terminal key release", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });
    fixture.textarea.dispatchEvent(keyboardEvent("a", { code: "KeyA" }));
    fixture.textarea.dispatchEvent(
      keyboardEvent(
        "a",
        { code: "KeyA", ctrlKey: true },
        "keyup",
      ),
    );

    expect(fixture.sent).toEqual(["\u001b[97u", "\u001b[97;1:3u"]);
    fixture.input.destroy();
  });

  it("marks synthetic remapped Backspace events as repeats", () => {
    vi.useFakeTimers();
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 10,
    });

    fixture.textarea.dispatchEvent(
      keyboardEvent("Backspace", { code: "CapsLock" }),
    );
    vi.advanceTimersByTime(500);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Backspace", { code: "CapsLock" }, "keyup"),
    );

    expect(fixture.sent).toEqual([
      "\u001b[127u",
      "\u001b[127;1:2u",
      "\u001b[127;1:3u",
    ]);
    fixture.input.destroy();
    vi.useRealTimers();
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

  it("leaves Ctrl, Alt, and Meta shortcuts browser-owned by default", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const shortcuts = [
      keyboardEvent("c", { code: "KeyC", ctrlKey: true }),
      keyboardEvent("x", { altKey: true, code: "KeyX" }),
      keyboardEvent("x", { code: "KeyX", metaKey: true }),
    ];

    for (const shortcut of shortcuts) {
      fixture.textarea.dispatchEvent(shortcut);
      expect(shortcut.defaultPrevented).toBe(false);
    }

    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("keeps unmodified and Shift-only input terminal-owned", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const ordinary = keyboardEvent("a", { code: "KeyA" });
    const shiftedEnter = keyboardEvent("Enter", { shiftKey: true });

    fixture.textarea.dispatchEvent(ordinary);
    fixture.textarea.dispatchEvent(shiftedEnter);

    expect(ordinary.defaultPrevented).toBe(true);
    expect(shiftedEnter.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual(["a", "\r"]);
    fixture.input.destroy();
  });

  it("toggles passthrough symmetrically without leaking repeated chords", () => {
    const changes: boolean[] = [];
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 7,
      onPassthroughModeChange: (active) => changes.push(active),
    });
    const activate = keyboardEvent("P", {
      altKey: true,
      code: "KeyP",
      ctrlKey: true,
      shiftKey: true,
    });
    const repeated = keyboardEvent("P", {
      altKey: true,
      code: "KeyP",
      ctrlKey: true,
      repeat: true,
      shiftKey: true,
    });

    fixture.textarea.dispatchEvent(activate);
    fixture.textarea.dispatchEvent(repeated);

    expect(activate.defaultPrevented).toBe(true);
    expect(repeated.defaultPrevented).toBe(true);
    expect(fixture.input.isPassthroughMode()).toBe(true);
    expect(changes).toEqual([true]);
    expect(fixture.sent).toEqual([]);

    const deactivate = keyboardEvent("P", {
      altKey: true,
      code: "KeyP",
      ctrlKey: true,
      shiftKey: true,
    });
    fixture.textarea.dispatchEvent(deactivate);
    expect(deactivate.defaultPrevented).toBe(true);
    expect(fixture.input.isPassthroughMode()).toBe(false);
    expect(changes).toEqual([true, false]);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("routes modified keys through the negotiated protocol in passthrough", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 7,
    });
    fixture.input.setPassthroughMode(true);
    const shortcuts = [
      keyboardEvent("c", { ctrlKey: true }),
      keyboardEvent("v", { ctrlKey: true }),
      keyboardEvent("x", { altKey: true }),
      keyboardEvent("x", { metaKey: true }),
      keyboardEvent("Enter", { ctrlKey: true }),
      keyboardEvent("Enter", { altKey: true }),
      keyboardEvent("Enter", { metaKey: true }),
      keyboardEvent("1", { code: "Digit1", ctrlKey: true }),
      keyboardEvent(";", { code: "Semicolon", ctrlKey: true }),
      keyboardEvent("F10", { ctrlKey: true, shiftKey: true }),
      keyboardEvent("ContextMenu", { ctrlKey: true }),
    ];

    for (const shortcut of shortcuts) {
      fixture.textarea.dispatchEvent(shortcut);
      expect(shortcut.defaultPrevented).toBe(true);
    }

    expect(fixture.sent).toEqual([
      "\u001b[99;5u",
      "\u001b[118;5u",
      "\u001b[120;3u",
      "\u001b[120;9u",
      "\u001b[13;5u",
      "\u001b[13;3u",
      "\u001b[13;9u",
      "\u001b[49;5u",
      "\u001b[59;5u",
      "\u001b[21;6~",
      "\u001b[29;5~",
    ]);
    fixture.input.destroy();
  });

  it("routes passthrough shortcuts from an owned status-bar control", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 7,
      ownedKeyboardRoot: true,
    });
    fixture.input.setPassthroughMode(true);
    fixture.document.activeElement = fixture.ownedKeyboardRoot;
    const shortcut = keyboardEvent("c", { code: "KeyC", ctrlKey: true });

    fixture.document.dispatchEvent(shortcut);

    expect(shortcut.defaultPrevented).toBe(true);
    expect(fixture.document.activeElement).toBe(fixture.textarea);
    expect(fixture.sent).toEqual(["\u001b[99;5u"]);
    fixture.input.destroy();
  });

  it("claims unencodable modified keys throughout passthrough", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    fixture.input.setPassthroughMode(true);
    const unsupported = keyboardEvent("Unidentified", {
      code: "Unknown",
      ctrlKey: true,
    });
    const potentialAltGraphPrelude = keyboardEvent("Control", {
      code: "ControlLeft",
      ctrlKey: true,
    });
    const terminalAlt = keyboardEvent("Alt", {
      altKey: true,
      code: "AltLeft",
    });
    const terminalAltUp = keyboardEvent(
      "Alt",
      { code: "AltLeft" },
      "keyup",
    );

    fixture.textarea.dispatchEvent(unsupported);
    fixture.textarea.dispatchEvent(potentialAltGraphPrelude);
    fixture.textarea.dispatchEvent(terminalAlt);
    fixture.textarea.dispatchEvent(terminalAltUp);

    expect(unsupported.defaultPrevented).toBe(true);
    expect(potentialAltGraphPrelude.defaultPrevented).toBe(false);
    expect(terminalAlt.defaultPrevented).toBe(true);
    expect(terminalAltUp.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("keeps selected-output Ctrl-C browser-owned by default", () => {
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

    expect(interrupt.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
    expect(fixture.document.activeElement).toBe(fixture.textarea);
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

  it("captures Ctrl-C after terminal selection in passthrough mode", () => {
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
    fixture.input.setPassthroughMode(true);
    const interrupt = keyboardEvent("c", { ctrlKey: true });

    fixture.document.dispatchEvent(interrupt);

    expect(interrupt.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual(["\u0003"]);
    expect(fixture.transmissions).toEqual(["\u001b[I", "\u0003"]);
    expect(fixture.document.activeElement).toBe(fixture.textarea);
    fixture.input.destroy();
  });

  it("routes passthrough shortcuts from a terminal-owned focused control", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 7,
    });
    const terminalControl = new EventTarget() as EventTarget & Node;
    fixture.root.containedNodes.add(terminalControl);
    fixture.document.activeElement = terminalControl;
    fixture.document.selection = null;
    fixture.input.setPassthroughMode(true);
    const shortcut = keyboardEvent("ArrowDown", {
      code: "ArrowDown",
      ctrlKey: true,
    });

    fixture.document.dispatchEvent(shortcut);

    expect(shortcut.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual(["\u001b[1;5B"]);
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
    fixture.input.setPassthroughMode(true);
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

  it("toggles from page focus and resets the mode on destruction", () => {
    const changes: boolean[] = [];
    const document = new FakeDocument();
    const root = new FakePointerElement(document);
    const textarea = new FakePointerElement(document);
    const input = new TerminalInput(
      root as unknown as HTMLElement,
      textarea as unknown as HTMLTextAreaElement,
      {} as TerminalCore,
      vi.fn(),
      { onPassthroughModeChange: (active) => changes.push(active) },
    );
    document.activeElement = document.body;
    const toggle = keyboardEvent("P", {
      altKey: true,
      code: "KeyP",
      ctrlKey: true,
      shiftKey: true,
    });

    document.dispatchEvent(toggle);

    expect(toggle.defaultPrevented).toBe(true);
    expect(input.isPassthroughMode()).toBe(true);
    expect(document.activeElement).toBe(textarea);
    input.destroy();
    expect(changes).toEqual([true, false]);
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
  it("encodes pure composed text when report-all requests associated text", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 24,
    });
    fixture.textarea.dispatchEvent(new Event("compositionstart"));
    fixture.textarea.dispatchEvent(new Event("compositionend"));
    fixture.textarea.value = "éλ";
    fixture.textarea.dispatchEvent(new Event("input"));

    expect(fixture.sent).toEqual(["\u001b[0;;233:955u"]);
    fixture.input.destroy();
  });

  it("suppresses pure composed text content in report-all event-only mode", () => {
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      keyboardFlags: 8,
    });
    fixture.textarea.value = "é";
    fixture.textarea.dispatchEvent(new Event("input"));

    expect(fixture.sent).toEqual(["\u001b[0u"]);
    fixture.input.destroy();
  });

  it("keeps AltGraph layout text native in both keyboard modes", () => {
    for (const passthrough of [false, true]) {
      const fixture = pointerInputFixture({
        mode: 0,
        sgr: false,
        focus: false,
      });
      fixture.input.setPassthroughMode(passthrough);
      const altGraph = keyboardEvent("@", {
        altKey: true,
        code: "KeyQ",
        ctrlKey: true,
      });
      Object.defineProperty(altGraph, "getModifierState", {
        value: (modifier: string) => modifier === "AltGraph",
      });

      fixture.textarea.dispatchEvent(altGraph);
      fixture.textarea.value = "@";
      fixture.textarea.dispatchEvent(new Event("input"));

      expect(altGraph.defaultPrevented).toBe(false);
      expect(fixture.sent).toEqual(["@"]);
      fixture.input.destroy();
    }
  });

  it("discards the Windows AltGraph ControlLeft prelude", () => {
    for (const passthrough of [false, true]) {
      const fixture = pointerInputFixture({
        mode: 0,
        sgr: false,
        focus: false,
        keyboardFlags: 31,
      });
      fixture.input.setPassthroughMode(passthrough);
      const control = keyboardEvent("Control", {
        code: "ControlLeft",
        ctrlKey: true,
      });
      const altGraph = keyboardEvent("AltGraph", {
        altKey: true,
        code: "AltRight",
        ctrlKey: true,
      });
      const text = keyboardEvent("@", {
        altKey: true,
        code: "KeyQ",
        ctrlKey: true,
      });
      for (const event of [altGraph, text]) {
        Object.defineProperty(event, "getModifierState", {
          value: (modifier: string) => modifier === "AltGraph",
        });
      }

      if (passthrough) {
        fixture.textarea.dispatchEvent(
          keyboardEvent("x", { code: "KeyX" }),
        );
      }
      fixture.textarea.dispatchEvent(control);
      fixture.textarea.dispatchEvent(altGraph);
      fixture.textarea.dispatchEvent(text);
      fixture.textarea.value = "@";
      fixture.textarea.dispatchEvent(new Event("input"));
      const textRelease = keyboardEvent(
        "@",
        { altKey: true, code: "KeyQ", ctrlKey: true },
        "keyup",
      );
      const altGraphRelease = keyboardEvent(
        "AltGraph",
        { code: "AltRight", ctrlKey: true },
        "keyup",
      );
      for (const event of [textRelease, altGraphRelease]) {
        Object.defineProperty(event, "getModifierState", {
          value: (modifier: string) => modifier === "AltGraph",
        });
        fixture.textarea.dispatchEvent(event);
      }
      fixture.textarea.dispatchEvent(
        keyboardEvent("Control", { code: "ControlLeft" }, "keyup"),
      );
      if (passthrough) {
        fixture.textarea.dispatchEvent(
          keyboardEvent("x", { code: "KeyX" }, "keyup"),
        );
      }

      expect(control.defaultPrevented).toBe(false);
      expect(altGraph.defaultPrevented).toBe(false);
      expect(text.defaultPrevented).toBe(false);
      expect(fixture.sent).toEqual(
        passthrough
          ? [
              "\u001b[120;;120u",
              "\u001b[0;;64u",
              "\u001b[120;1:3u",
            ]
          : ["\u001b[0;;64u"],
      );
      fixture.input.destroy();
    }
  });

  it("consumes the explicit toggle without committing active composition", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    fixture.textarea.dispatchEvent(new Event("compositionstart"));
    const toggle = keyboardEvent("P", {
      altKey: true,
      code: "KeyP",
      ctrlKey: true,
      shiftKey: true,
    });

    fixture.textarea.dispatchEvent(toggle);

    expect(toggle.defaultPrevented).toBe(true);
    expect(fixture.input.isPassthroughMode()).toBe(true);
    expect(fixture.sent).toEqual([]);
    fixture.textarea.dispatchEvent(new Event("compositionend"));
    fixture.input.destroy();
  });

  it("keeps browser-produced Option text out of terminal input", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const optionText = keyboardEvent("ø", { altKey: true, code: "KeyO" });
    fixture.textarea.dispatchEvent(optionText);
    fixture.textarea.value = "ø";
    fixture.textarea.dispatchEvent(new Event("input"));
    fixture.textarea.dispatchEvent(
      keyboardEvent("ø", { altKey: true, code: "KeyO" }, "keyup"),
    );

    const optionDeadKey = keyboardEvent("Dead", {
      altKey: true,
      code: "KeyE",
    });
    fixture.textarea.dispatchEvent(optionDeadKey);
    fixture.textarea.dispatchEvent(new Event("compositionstart"));
    fixture.textarea.value = "é";
    const interim = new Event("input");
    Object.defineProperty(interim, "isComposing", { value: true });
    fixture.textarea.dispatchEvent(interim);
    fixture.textarea.dispatchEvent(new Event("compositionend"));
    const committed = new Event("input");
    Object.defineProperty(committed, "isComposing", { value: false });
    fixture.textarea.dispatchEvent(committed);
    fixture.textarea.dispatchEvent(
      keyboardEvent("Dead", { altKey: true, code: "KeyE" }, "keyup"),
    );

    expect(optionText.defaultPrevented).toBe(false);
    expect(optionDeadKey.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
    expect(fixture.textarea.value).toBe("");
    fixture.input.destroy();
  });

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

  it("routes a browser-owned Ctrl-V clipboard event to the terminal once", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const shortcut = keyboardEvent("v", { code: "KeyV", ctrlKey: true });
    const paste = clipboardEvent(
      "paste",
      {
        getData: () => "  browser clipboard  \n    nested\t\n  final ",
        items: [],
      },
      fixture.textarea,
    );

    fixture.textarea.dispatchEvent(shortcut);
    fixture.document.dispatchEvent(paste);
    fixture.document.dispatchEvent(paste);

    expect(shortcut.defaultPrevented).toBe(false);
    expect(paste.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual(["browser clipboard\n  nested\nfinal"]);
    fixture.input.destroy();
  });

  it("extracts browser clipboard images synchronously", () => {
    const image = new Blob(["image"], { type: "image/png" });
    const paste = vi.fn();
    const fixture = pointerInputFixture({
      mode: 0,
      sgr: false,
      focus: false,
      paste,
    });
    const event = clipboardEvent(
      "paste",
      {
        getData: () => "caption",
        items: [
          {
            getAsFile: () => image as File,
            kind: "file",
            type: "image/png",
          },
          { getAsFile: () => null, kind: "string", type: "text/plain" },
        ],
      },
      fixture.root,
    );

    fixture.document.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(paste).toHaveBeenCalledOnce();
    expect(paste).toHaveBeenCalledWith("caption", [image]);
    fixture.input.destroy();
  });

  it("accepts a body-targeted paste when terminal output is selected", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const selectedNode = {} as Node;
    fixture.root.containedNodes.add(selectedNode);
    fixture.document.selection = {
      anchorNode: selectedNode,
      focusNode: selectedNode,
      isCollapsed: false,
    } as Selection;
    const event = clipboardEvent(
      "paste",
      { getData: () => "selection paste", items: [] },
      fixture.document.body,
    );

    fixture.document.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual(["selection paste"]);
    fixture.input.destroy();
  });

  it("does not steal paste from external controls or prior handlers", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const external = new EventTarget();
    const externalPaste = clipboardEvent(
      "paste",
      { getData: () => "external", items: [] },
      external,
    );
    const preventedPaste = clipboardEvent(
      "paste",
      { getData: () => "prevented", items: [] },
      fixture.textarea,
    );
    preventedPaste.preventDefault();

    fixture.document.dispatchEvent(externalPaste);
    fixture.document.dispatchEvent(preventedPaste);

    expect(externalPaste.defaultPrevented).toBe(false);
    expect(preventedPaste.defaultPrevented).toBe(true);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("does not steal a body-targeted paste from an active external control", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const selectedNode = {} as Node;
    fixture.root.containedNodes.add(selectedNode);
    fixture.document.selection = {
      anchorNode: selectedNode,
      focusNode: selectedNode,
      isCollapsed: false,
    } as Selection;
    fixture.document.activeElement = new EventTarget();
    const paste = clipboardEvent(
      "paste",
      { getData: () => "external", items: [] },
      fixture.document.body,
    );

    fixture.document.dispatchEvent(paste);

    expect(paste.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("stops handling clipboard events after destruction", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    fixture.input.destroy();
    const paste = clipboardEvent(
      "paste",
      { getData: () => "late paste", items: [] },
      fixture.textarea,
    );

    fixture.document.dispatchEvent(paste);

    expect(paste.defaultPrevented).toBe(false);
    expect(fixture.sent).toEqual([]);
  });
});

describe("terminal copy input", () => {
  it("copies a dedented terminal-owned selection through the browser event", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const selectedNode = {} as Node;
    fixture.root.containedNodes.add(selectedNode);
    fixture.document.selection = {
      anchorNode: selectedNode,
      focusNode: selectedNode,
      isCollapsed: false,
      toString: () => "  first   \r\n    second  \r\n  third\t",
    } as Selection;
    const setData = vi.fn();
    const shortcut = keyboardEvent("c", { code: "KeyC", ctrlKey: true });
    const copy = clipboardEvent("copy", { setData }, fixture.document.body);

    fixture.textarea.dispatchEvent(shortcut);
    fixture.document.dispatchEvent(copy);

    expect(shortcut.defaultPrevented).toBe(false);
    expect(copy.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledOnce();
    expect(setData).toHaveBeenCalledWith(
      "text/plain",
      "first\n  second\nthird",
    );
    expect(fixture.sent).toEqual([]);
    fixture.input.destroy();
  });

  it("does not steal copy from an external target or selection", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const selectedNode = {} as Node;
    fixture.root.containedNodes.add(selectedNode);
    fixture.document.selection = {
      anchorNode: selectedNode,
      focusNode: selectedNode,
      isCollapsed: false,
      toString: () => "terminal",
    } as Selection;
    const setData = vi.fn();
    const copy = clipboardEvent("copy", { setData }, new EventTarget());

    fixture.document.dispatchEvent(copy);

    expect(copy.defaultPrevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
    fixture.input.destroy();
  });

  it("does not steal a body-targeted copy from an active external control", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const selectedNode = {} as Node;
    fixture.root.containedNodes.add(selectedNode);
    fixture.document.selection = {
      anchorNode: selectedNode,
      focusNode: selectedNode,
      isCollapsed: false,
      toString: () => "terminal",
    } as Selection;
    fixture.document.activeElement = new EventTarget();
    const setData = vi.fn();
    const copy = clipboardEvent(
      "copy",
      { setData },
      fixture.document.body,
    );

    fixture.document.dispatchEvent(copy);

    expect(copy.defaultPrevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
    fixture.input.destroy();
  });

  it("does not override an already-handled copy or survive destruction", () => {
    const fixture = pointerInputFixture({ mode: 0, sgr: false, focus: false });
    const selectedNode = {} as Node;
    fixture.root.containedNodes.add(selectedNode);
    fixture.document.selection = {
      anchorNode: selectedNode,
      focusNode: selectedNode,
      isCollapsed: false,
      toString: () => "terminal",
    } as Selection;
    const setData = vi.fn();
    const preventedCopy = clipboardEvent(
      "copy",
      { setData },
      fixture.document,
    );
    preventedCopy.preventDefault();
    fixture.document.dispatchEvent(preventedCopy);
    fixture.input.destroy();
    const lateCopy = clipboardEvent(
      "copy",
      { setData },
      fixture.document,
    );
    fixture.document.dispatchEvent(lateCopy);

    expect(setData).not.toHaveBeenCalled();
    expect(lateCopy.defaultPrevented).toBe(false);
  });
});
