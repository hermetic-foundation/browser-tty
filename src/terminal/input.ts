import type { TerminalCore } from "@wterm/core";
import {
  normalizeClipboardText,
  TerminalContextMenu,
  terminalSelectionText,
  type TerminalClipboard,
} from "./context-menu.js";
import {
  encodeMouseReport,
  focusReport,
  terminalMouseButton,
  type EncodedTerminalInput,
  type MouseModifiers,
  type TerminalCell,
  type TerminalMouseButton,
  type TerminalMouseReport,
} from "./mouse-protocol.js";

const NORMAL_NAVIGATION: Readonly<Record<string, string>> = {
  ArrowUp: "\u001b[A",
  ArrowDown: "\u001b[B",
  ArrowRight: "\u001b[C",
  ArrowLeft: "\u001b[D",
  Home: "\u001b[H",
  End: "\u001b[F",
  Clear: "\u001b[E",
};

const APPLICATION_NAVIGATION: Readonly<Record<string, string>> = {
  ArrowUp: "\u001bOA",
  ArrowDown: "\u001bOB",
  ArrowRight: "\u001bOC",
  ArrowLeft: "\u001bOD",
  Home: "\u001bOH",
  End: "\u001bOF",
  Clear: "\u001bOE",
};

const FIXED_KEYS: Readonly<Record<string, string>> = {
  Enter: "\r",
  Backspace: "\u007f",
  Tab: "\t",
  Escape: "\u001b",
  Insert: "\u001b[2~",
  Delete: "\u001b[3~",
  PageUp: "\u001b[5~",
  PageDown: "\u001b[6~",
  F1: "\u001bOP",
  F2: "\u001bOQ",
  F3: "\u001bOR",
  F4: "\u001bOS",
  F5: "\u001b[15~",
  F6: "\u001b[17~",
  F7: "\u001b[18~",
  F8: "\u001b[19~",
  F9: "\u001b[20~",
  F10: "\u001b[21~",
  F11: "\u001b[23~",
  F12: "\u001b[24~",
  ContextMenu: "\u001b[29~",
};

const CSI_FINAL_KEYS: Readonly<Record<string, string>> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  Home: "H",
  End: "F",
  Clear: "E",
  F1: "P",
  F2: "Q",
  F4: "S",
};

const CSI_TILDE_KEYS: Readonly<Record<string, number>> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
  // Modified F3 uses CSI 13 ~ because CSI R is a cursor-position report.
  F3: 13,
  F5: 15,
  F6: 17,
  F7: 18,
  F8: 19,
  F9: 20,
  F10: 21,
  F11: 23,
  F12: 24,
  ContextMenu: 29,
};

const BASE_LAYOUT_PUNCTUATION: Readonly<Record<string, string>> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Space: " ",
};

const LEGACY_CTRL_CHARACTERS: Readonly<Record<string, string>> = {
  " ": "\u0000",
  "/": "\u001f",
  "0": "0",
  "1": "1",
  "2": "\u0000",
  "3": "\u001b",
  "4": "\u001c",
  "5": "\u001d",
  "6": "\u001e",
  "7": "\u001f",
  "8": "\u007f",
  "9": "9",
  "?": "\u007f",
  "@": "\u0000",
  "[": "\u001b",
  "\\": "\u001c",
  "]": "\u001d",
  "^": "\u001e",
  _: "\u001f",
  "~": "\u001e",
};

const KITTY_FUNCTIONAL_KEYS: Readonly<Record<string, number>> = {
  CapsLock: 57358,
  ScrollLock: 57359,
  NumLock: 57360,
  PrintScreen: 57361,
  Pause: 57362,
  ContextMenu: 57363,
  MediaPlay: 57428,
  MediaPause: 57429,
  MediaPlayPause: 57430,
  MediaReverse: 57431,
  MediaStop: 57432,
  MediaFastForward: 57433,
  MediaRewind: 57434,
  MediaTrackNext: 57435,
  MediaTrackPrevious: 57436,
  MediaRecord: 57437,
  AudioVolumeDown: 57438,
  AudioVolumeUp: 57439,
  AudioVolumeMute: 57440,
};

const KITTY_MODIFIER_CODES: Readonly<Record<string, number>> = {
  ShiftLeft: 57441,
  ControlLeft: 57442,
  AltLeft: 57443,
  MetaLeft: 57444,
  ShiftRight: 57447,
  ControlRight: 57448,
  AltRight: 57449,
  MetaRight: 57450,
};

const KITTY_NUMPAD_CODES: Readonly<Record<string, number>> = {
  Numpad0: 57399,
  Numpad1: 57400,
  Numpad2: 57401,
  Numpad3: 57402,
  Numpad4: 57403,
  Numpad5: 57404,
  Numpad6: 57405,
  Numpad7: 57406,
  Numpad8: 57407,
  Numpad9: 57408,
  NumpadDecimal: 57409,
  NumpadDivide: 57410,
  NumpadMultiply: 57411,
  NumpadSubtract: 57412,
  NumpadAdd: 57413,
  NumpadEnter: 57414,
  NumpadEqual: 57415,
  NumpadComma: 57416,
};

const KITTY_NUMPAD_NAVIGATION_CODES: Readonly<Record<string, number>> = {
  ArrowLeft: 57417,
  ArrowRight: 57418,
  ArrowUp: 57419,
  ArrowDown: 57420,
  PageUp: 57421,
  PageDown: 57422,
  Home: 57423,
  End: 57424,
  Insert: 57425,
  Delete: 57426,
  Clear: 57427,
};

const KEYBOARD_DISAMBIGUATE = 0x01;
const KEYBOARD_REPORT_EVENTS = 0x02;
const KEYBOARD_REPORT_ALTERNATE_KEYS = 0x04;
const KEYBOARD_REPORT_ALL_KEYS = 0x08;
const KEYBOARD_REPORT_ASSOCIATED_TEXT = 0x10;

type KeyboardEventKind = "press" | "repeat" | "release";

const NON_TEXT_KEY_VALUES = new Set(["Dead", "Process", "Unidentified"]);

export interface KeyStroke {
  key: string;
  code?: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  getModifierState?: (keyArg: string) => boolean;
}

function copyKeyStroke(event: KeyboardEvent): KeyStroke {
  return {
    key: event.key,
    code: event.code,
    altKey: event.altKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
    repeat: event.repeat,
    ...(typeof event.getModifierState === "function"
      ? {
          getModifierState: (modifier: string) =>
            event.getModifierState(modifier),
        }
      : {}),
  };
}

const REMAPPED_BACKSPACE_REPEAT_DELAY_MS = 500;
const REMAPPED_BACKSPACE_REPEAT_INTERVAL_MS = 33;

interface RemappedBackspaceRepeat {
  readonly code: string;
  readonly repeatSequence: string;
  delay: ReturnType<typeof setTimeout> | undefined;
  interval: ReturnType<typeof setInterval> | undefined;
  lastSyntheticAt: number | undefined;
}

export function isAltGraph(event: KeyStroke): boolean {
  return event.getModifierState?.("AltGraph") === true;
}

export function hasShortcutModifier(event: KeyStroke): boolean {
  return event.ctrlKey || event.altKey || event.metaKey;
}

export function isPassthroughToggle(event: KeyStroke): boolean {
  return (
    event.key.toLowerCase() === "p" &&
    event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    event.shiftKey &&
    !isAltGraph(event)
  );
}

export function selectionBelongsToTerminal(
  root: Pick<HTMLElement, "contains">,
  selection: Pick<
    Selection,
    "anchorNode" | "focusNode" | "isCollapsed"
  > | null,
): boolean {
  return Boolean(
    selection !== null &&
      !selection.isCollapsed &&
      selection.anchorNode !== null &&
      selection.focusNode !== null &&
      root.contains(selection.anchorNode) &&
      root.contains(selection.focusNode),
  );
}

export function shouldFocusAfterPointerUp(
  selection: Pick<Selection, "isCollapsed"> | null | undefined,
): boolean {
  return selection?.isCollapsed ?? true;
}

/** Seed the caret anchor required to extend an empty Shift selection. */
export function prepareNativeSelection(
  root: HTMLElement,
  clientX: number,
  clientY: number,
): boolean {
  const document = root.ownerDocument;
  if (document === undefined) return false;
  const selection = document.defaultView?.getSelection();
  if (
    selection === null ||
    selection === undefined ||
    (selection.rangeCount > 0 && !selection.isCollapsed)
  ) {
    return false;
  }

  let range = document.caretRangeFromPoint?.(clientX, clientY);
  if (range === null || range === undefined) {
    const position = document.caretPositionFromPoint?.(clientX, clientY);
    if (position === null || position === undefined) return false;
    range = document.createRange();
    range.setStart(position.offsetNode, position.offset);
    range.collapse(true);
  }
  if (!root.contains(range.startContainer)) {
    return false;
  }

  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

function keyboardModifier(
  event: KeyStroke,
  flags: number,
  includeLocks = false,
): number {
  const reportLocks =
    (includeLocks &&
      (flags & (KEYBOARD_DISAMBIGUATE | KEYBOARD_REPORT_EVENTS)) !== 0) ||
    (flags & KEYBOARD_REPORT_ALL_KEYS) !== 0;
  return (
    1 +
    (event.shiftKey ? 1 : 0) +
    (event.altKey ? 2 : 0) +
    (event.ctrlKey ? 4 : 0) +
    // DOM Meta is Command/Super, which is distinct from terminal Alt.
    (event.metaKey ? 8 : 0) +
    // Text keys only carry lock state in report-all mode. Functional keys opt
    // in below because their enhanced reports always include active locks.
    // Browsers do not expose Hyper or X11 Meta.
    (reportLocks && event.getModifierState?.("CapsLock") === true ? 64 : 0) +
    (reportLocks && event.getModifierState?.("NumLock") === true ? 128 : 0)
  );
}

function keyboardEventType(kind: KeyboardEventKind, flags: number): string {
  if ((flags & KEYBOARD_REPORT_EVENTS) === 0 || kind === "press") return "";
  return kind === "repeat" ? ":2" : ":3";
}

function singleCodePoint(value: string): number | undefined {
  const characters = Array.from(value);
  return characters.length === 1 ? characters[0]?.codePointAt(0) : undefined;
}

function baseLayoutCodePoint(code: string | undefined): number | undefined {
  if (code === undefined) return undefined;
  if (/^Key[A-Z]$/u.test(code)) {
    return code.charCodeAt(3) + 32;
  }
  if (/^Digit[0-9]$/u.test(code)) return code.charCodeAt(5);
  return BASE_LAYOUT_PUNCTUATION[code]?.codePointAt(0);
}

function unshiftedKeyCode(event: KeyStroke): number | undefined {
  const keyCode = singleCodePoint(event.key);
  if (keyCode === undefined) return undefined;

  const lower = event.key.toLowerCase();
  const lowerCode = singleCodePoint(lower);
  if (lowerCode !== undefined && lowerCode !== keyCode) return lowerCode;

  // KeyboardEvent exposes the shifted character but not the current layout's
  // unshifted punctuation. `code` still gives us the PC-101 base-layout key.
  if (event.shiftKey) return baseLayoutCodePoint(event.code) ?? keyCode;
  return keyCode;
}

function csiUKeyField(event: KeyStroke, flags: number): string | undefined {
  const primary = unshiftedKeyCode(event);
  if (primary === undefined) return undefined;
  if ((flags & KEYBOARD_REPORT_ALTERNATE_KEYS) === 0) {
    return String(primary);
  }

  const eventKey = singleCodePoint(event.key);
  const shifted =
    event.shiftKey && eventKey !== undefined && eventKey !== primary
      ? eventKey
      : undefined;
  const candidateBase = baseLayoutCodePoint(event.code);
  const base = candidateBase === primary ? undefined : candidateBase;
  if (shifted !== undefined) {
    return base === undefined
      ? `${primary}:${shifted}`
      : `${primary}:${shifted}:${base}`;
  }
  return base === undefined ? String(primary) : `${primary}::${base}`;
}

function kittyNumpadCode(event: KeyStroke): number | undefined {
  if (event.code === undefined || !event.code.startsWith("Numpad")) {
    return undefined;
  }
  return (
    KITTY_NUMPAD_NAVIGATION_CODES[event.key] ??
    KITTY_NUMPAD_CODES[event.code]
  );
}

function kittyModifierCode(event: KeyStroke): number | undefined {
  return event.code === undefined
    ? undefined
    : KITTY_MODIFIER_CODES[event.code];
}

function kittyFunctionalCode(event: KeyStroke): number | undefined {
  const numberedFunction = /^F([1-9]|[12][0-9]|3[0-5])$/u.exec(event.key);
  if (numberedFunction !== null) {
    const number = Number(numberedFunction[1]);
    if (number >= 13) return 57363 + number;
  }
  return KITTY_FUNCTIONAL_KEYS[event.key];
}

function associatedText(
  event: KeyStroke,
  flags: number,
  kind: KeyboardEventKind,
): string | undefined {
  if (
    kind === "release" ||
    (flags & KEYBOARD_REPORT_ALL_KEYS) === 0 ||
    (flags & KEYBOARD_REPORT_ASSOCIATED_TEXT) === 0 ||
    // Browser-reported shortcut chords produce actions, not text. AltGraph
    // layout text takes the separate native-input path below.
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    kittyModifierCode(event) !== undefined ||
    KITTY_NUMPAD_NAVIGATION_CODES[event.key] !== undefined ||
    kittyFunctionalCode(event) !== undefined ||
    FIXED_KEYS[event.key] !== undefined ||
    NORMAL_NAVIGATION[event.key] !== undefined ||
    NON_TEXT_KEY_VALUES.has(event.key)
  ) {
    return undefined;
  }

  const codePoints = Array.from(event.key, (character) =>
    character.codePointAt(0),
  );
  if (
    codePoints.length === 0 ||
    codePoints.some(
      (codePoint) =>
        codePoint === undefined ||
        codePoint < 0x20 ||
        (codePoint >= 0x7f && codePoint <= 0x9f),
    )
  ) {
    return undefined;
  }
  return codePoints.join(":");
}

function pureTextSequence(text: string, flags: number): string {
  if ((flags & KEYBOARD_REPORT_ALL_KEYS) === 0) return text;
  if ((flags & KEYBOARD_REPORT_ASSOCIATED_TEXT) === 0) {
    return "\u001b[0u";
  }

  const codePoints = Array.from(text, (character) => character.codePointAt(0));
  const safe = codePoints.every(
    (codePoint) =>
      codePoint !== undefined &&
      codePoint >= 0x20 &&
      !(codePoint >= 0x7f && codePoint <= 0x9f),
  );
  return !safe || codePoints.length === 0
    ? "\u001b[0u"
    : `\u001b[0;;${codePoints.join(":")}u`;
}

function encodeCsiU(
  keyField: string,
  event: KeyStroke,
  flags: number,
  kind: KeyboardEventKind,
  text: string | undefined = undefined,
  includeLocks = false,
): string {
  const modifier = keyboardModifier(event, flags, includeLocks);
  const eventType = keyboardEventType(kind, flags);
  if (text !== undefined) {
    const modifierField =
      modifier === 1 && eventType.length === 0
        ? ""
        : `${modifier}${eventType}`;
    return `\u001b[${keyField};${modifierField};${text}u`;
  }
  return modifier === 1 && eventType.length === 0
    ? `\u001b[${keyField}u`
    : `\u001b[${keyField};${modifier}${eventType}u`;
}

function encodeCsiFinal(
  final: string,
  event: KeyStroke,
  flags: number,
  kind: KeyboardEventKind,
): string {
  return `\u001b[1;${keyboardModifier(event, flags, true)}${keyboardEventType(kind, flags)}${final}`;
}

function encodeCsiTilde(
  parameter: number,
  event: KeyStroke,
  flags: number,
  kind: KeyboardEventKind,
): string {
  return `\u001b[${parameter};${keyboardModifier(event, flags, true)}${keyboardEventType(kind, flags)}~`;
}

function legacyCtrlCharacter(codePoint: number): string {
  const key = String.fromCodePoint(codePoint).toLowerCase();
  const letter = key.codePointAt(0);
  if (
    key.length === 1 &&
    letter !== undefined &&
    letter >= 97 &&
    letter <= 122
  ) {
    return String.fromCharCode(letter - 96);
  }

  return LEGACY_CTRL_CHARACTERS[key] ?? key;
}

export function keyToSequence(
  event: KeyStroke,
  applicationCursorKeys = false,
  keyboardEnhancementFlags = 0,
  kind: KeyboardEventKind = event.repeat === true ? "repeat" : "press",
  forceTypedReport = false,
): string | undefined {
  // AltGraph is commonly reported as Ctrl+Alt. Let the browser perform its
  // keyboard-layout mapping and deliver the resulting text through `input`.
  if (isAltGraph(event)) return undefined;

  const disambiguate =
    (keyboardEnhancementFlags & KEYBOARD_DISAMBIGUATE) !== 0;
  const reportEvents =
    (keyboardEnhancementFlags & KEYBOARD_REPORT_EVENTS) !== 0;
  const reportAll =
    (keyboardEnhancementFlags & KEYBOARD_REPORT_ALL_KEYS) !== 0;
  const reportTypedEvent = reportEvents && kind !== "press";
  const hasModifier =
    event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
  const hasReportedFunctionalModifier =
    keyboardModifier(event, keyboardEnhancementFlags, true) !== 1;
  const withAltPrefix = (sequence: string): string =>
    event.altKey ? `\u001b${sequence}` : sequence;

  if (kind === "release" && !reportEvents) return undefined;

  const modifierCode = kittyModifierCode(event);
  if (modifierCode !== undefined) {
    return reportAll
      ? encodeCsiU(
          String(modifierCode),
          event,
          keyboardEnhancementFlags,
          kind,
          undefined,
          true,
        )
      : undefined;
  }

  const numpadCode = kittyNumpadCode(event);
  if (numpadCode !== undefined && (disambiguate || reportAll)) {
    return encodeCsiU(
      String(numpadCode),
      event,
      keyboardEnhancementFlags,
      kind,
      associatedText(event, keyboardEnhancementFlags, kind),
      true,
    );
  }

  if (event.key === "Enter") {
    if (reportAll) {
      return encodeCsiU(
        "13",
        event,
        keyboardEnhancementFlags,
        kind,
        undefined,
        true,
      );
    }
    if (kind === "release") return undefined;
    // Keep the repo's Codex-compatible Shift+Enter behavior after progressive
    // negotiation while leaving ordinary Enter on its recovery-safe CR path.
    if (
      event.metaKey ||
      (disambiguate && (hasModifier || reportTypedEvent))
    ) {
      return encodeCsiU(
        "13",
        event,
        keyboardEnhancementFlags,
        kind,
        undefined,
        true,
      );
    }
    return withAltPrefix("\r");
  }

  if (event.key === "Backspace") {
    if (reportAll) {
      return encodeCsiU(
        "127",
        event,
        keyboardEnhancementFlags,
        kind,
        undefined,
        true,
      );
    }
    if (kind === "release") return undefined;
    if (event.metaKey) {
      return encodeCsiU(
        "127",
        event,
        keyboardEnhancementFlags,
        kind,
        undefined,
        true,
      );
    }
    return withAltPrefix(event.ctrlKey ? "\u0008" : "\u007f");
  }

  if (event.key === "Tab") {
    if (reportAll) {
      return encodeCsiU(
        "9",
        event,
        keyboardEnhancementFlags,
        kind,
        undefined,
        true,
      );
    }
    if (kind === "release") return undefined;
    if (event.metaKey || (event.ctrlKey && event.shiftKey)) {
      return encodeCsiU(
        "9",
        event,
        keyboardEnhancementFlags,
        kind,
        undefined,
        true,
      );
    }
    return withAltPrefix(event.shiftKey ? "\u001b[Z" : "\t");
  }

  if (event.key === "Escape") {
    if (reportAll || event.metaKey || disambiguate || reportTypedEvent) {
      return encodeCsiU(
        "27",
        event,
        keyboardEnhancementFlags,
        kind,
        undefined,
        true,
      );
    }
    return withAltPrefix("\u001b");
  }

  const csiFinal = CSI_FINAL_KEYS[event.key];
  if (
    csiFinal !== undefined &&
    (reportAll || hasReportedFunctionalModifier || reportTypedEvent)
  ) {
    return encodeCsiFinal(csiFinal, event, keyboardEnhancementFlags, kind);
  }
  const csiTilde = CSI_TILDE_KEYS[event.key];
  if (
    csiTilde !== undefined &&
    event.key !== "ContextMenu" &&
    (reportAll || hasReportedFunctionalModifier || reportTypedEvent)
  ) {
    return encodeCsiTilde(
      csiTilde,
      event,
      keyboardEnhancementFlags,
      kind,
    );
  }

  const functionalCode = kittyFunctionalCode(event);
  if (functionalCode !== undefined) {
    if (
      (event.key === "CapsLock" ||
        event.key === "ScrollLock" ||
        event.key === "NumLock") &&
      !reportAll
    ) {
      return undefined;
    }
    if (event.key === "ContextMenu" && !reportAll) {
      return hasReportedFunctionalModifier || reportTypedEvent
        ? encodeCsiTilde(29, event, keyboardEnhancementFlags, kind)
        : FIXED_KEYS.ContextMenu;
    }
    return encodeCsiU(
      String(functionalCode),
      event,
      keyboardEnhancementFlags,
      kind,
      undefined,
      true,
    );
  }

  const fixed = FIXED_KEYS[event.key];
  if (fixed !== undefined) return fixed;

  const navigation = applicationCursorKeys
    ? APPLICATION_NAVIGATION[event.key]
    : NORMAL_NAVIGATION[event.key];
  if (navigation !== undefined) return navigation;

  const text = associatedText(event, keyboardEnhancementFlags, kind);
  const keyField =
    csiUKeyField(event, keyboardEnhancementFlags) ??
    (reportAll && text !== undefined ? "0" : undefined);
  if (keyField === undefined) return undefined;
  const primaryCode = unshiftedKeyCode(event);
  if (primaryCode === undefined) {
    return reportAll
      ? encodeCsiU(
          keyField,
          event,
          keyboardEnhancementFlags,
          kind,
          text,
        )
      : undefined;
  }
  const asciiPrintable = primaryCode >= 0x20 && primaryCode <= 0x7e;
  const encodeCanonical =
    reportAll ||
    event.metaKey ||
    (event.ctrlKey && event.shiftKey && primaryCode !== 0x20) ||
    ((event.ctrlKey || event.altKey) && !asciiPrintable) ||
    (disambiguate && (event.ctrlKey || event.altKey)) ||
    (reportTypedEvent &&
      (event.ctrlKey || event.altKey || forceTypedReport));
  if (encodeCanonical) {
    return encodeCsiU(
      keyField,
      event,
      keyboardEnhancementFlags,
      kind,
      text,
    );
  }

  // Text-producing keys have no release representation unless report-all is
  // active. A repeat remains ordinary text in legacy-compatible modes.
  if (kind === "release") return undefined;

  if (event.ctrlKey) {
    return withAltPrefix(legacyCtrlCharacter(primaryCode));
  }
  return withAltPrefix(event.key);
}

export function preparePaste(text: string, bracketed: boolean): string {
  if (!bracketed) return text;

  // An ESC in clipboard text could otherwise terminate bracketed-paste mode
  // and inject a command after the closing marker.
  const safeText = text.replaceAll("\u001b", "");
  return `\u001b[200~${safeText}\u001b[201~`;
}

export interface TerminalInputOptions {
  readonly hitTestCell?: (
    clientX: number,
    clientY: number,
  ) => TerminalCell | undefined;
  readonly sendProtocol?: (data: EncodedTerminalInput) => void;
  /** Additional local controls whose modified keys belong to passthrough. */
  readonly ownedKeyboardRoots?: readonly HTMLElement[];
  readonly paste?: (text: string, images: readonly Blob[]) => Promise<void> | void;
  readonly onPasteError?: (message: string) => void;
  readonly onPassthroughModeChange?: (active: boolean) => void;
  readonly copyNewSessionAddress?: (
    clipboard: TerminalClipboard,
  ) => Promise<void>;
  readonly openNewSession?: () => Promise<void>;
  readonly canOpenAppearanceProfileSelector?: () => boolean;
  readonly openAppearanceProfileSelector?: () => void;
}

type TerminalInputCore = TerminalCore & {
  keyboardEnhancementFlags?: () => number;
};

interface ActivePointer {
  readonly button: TerminalMouseButton;
  readonly pointerId: number;
  lastCell: TerminalCell;
  lastModifiers: MouseModifiers;
}

interface ForwardedKeyPress {
  readonly forceTypedRelease: boolean;
  readonly passthroughMode: boolean;
  stroke: KeyStroke;
}

interface PendingModifierPress extends ForwardedKeyPress {
  readonly flags: number;
  readonly repeatSequences: string[];
  readonly sequence: string;
}

const buttonMask = (button: TerminalMouseButton): number =>
  button === 0 ? 1 : button === 1 ? 4 : 2;

const reportModifiers = (
  event: Pick<MouseEvent, "altKey" | "ctrlKey">,
): MouseModifiers => ({
  altKey: event.altKey,
  ctrlKey: event.ctrlKey,
  // Shift is reserved as the browser selection/scrollback escape hatch.
  shiftKey: false,
});

export class TerminalInput {
  private composing = false;
  private focused = false;
  private passthroughMode = false;
  private activePointer: ActivePointer | undefined;
  private readonly hitTestCell:
    | ((clientX: number, clientY: number) => TerminalCell | undefined)
    | undefined;
  private readonly sendProtocol: (data: EncodedTerminalInput) => void;
  private readonly ownedKeyboardRoots: readonly HTMLElement[];
  private readonly paste: (text: string, images: readonly Blob[]) => Promise<void>;
  private readonly onPasteError: ((message: string) => void) | undefined;
  private readonly onPassthroughModeChange:
    | ((active: boolean) => void)
    | undefined;
  private readonly contextMenu: TerminalContextMenu | undefined;
  private remappedBackspaceRepeat: RemappedBackspaceRepeat | undefined;
  private readonly browserOwnedShortcutKeys = new Set<string>();
  private readonly claimedPassthroughModifierKeys = new Set<string>();
  private browserOwnedComposition = false;
  private readonly forwardedKeyPresses = new Map<string, ForwardedKeyPress>();
  private readonly pendingModifierPresses = new Map<
    string,
    PendingModifierPress
  >();

  public constructor(
    private readonly root: HTMLElement,
    private readonly textarea: HTMLTextAreaElement,
    private readonly core: TerminalInputCore,
    private readonly send: (data: EncodedTerminalInput) => void,
    options: TerminalInputOptions = {},
  ) {
    this.hitTestCell = options.hitTestCell;
    this.sendProtocol = options.sendProtocol ?? send;
    this.ownedKeyboardRoots = options.ownedKeyboardRoots ?? [];
    this.onPasteError = options.onPasteError;
    this.onPassthroughModeChange = options.onPassthroughModeChange;
    this.paste = async (text, images) => {
      if (options.paste !== undefined) {
        await options.paste(text, images);
      } else if (text.length > 0) {
        this.send(preparePaste(text, this.core.bracketedPaste()));
      }
    };
    if (typeof root.ownerDocument.createElement === "function") {
      const clipboard = root.ownerDocument.defaultView?.navigator.clipboard;
      this.contextMenu = new TerminalContextMenu(root, {
        ...(clipboard === undefined ? {} : { clipboard }),
        ...(options.canOpenAppearanceProfileSelector === undefined
          ? {}
          : {
              canOpenAppearanceProfileSelector:
                options.canOpenAppearanceProfileSelector,
            }),
        focusTerminal: () => this.focus(),
        ...(options.copyNewSessionAddress === undefined
          ? {}
          : { onCopyNewSessionAddress: options.copyNewSessionAddress }),
        ...(options.openNewSession === undefined
          ? {}
          : { onOpenNewSession: options.openNewSession }),
        ...(options.openAppearanceProfileSelector === undefined
          ? {}
          : {
              openAppearanceProfileSelector:
                options.openAppearanceProfileSelector,
            }),
        onPaste: this.paste,
      });
    }
    textarea.addEventListener("keydown", this.onKeyDown);
    textarea.addEventListener("keyup", this.onKeyUp);
    textarea.addEventListener("compositionstart", this.onCompositionStart);
    textarea.addEventListener("compositionend", this.onCompositionEnd);
    textarea.addEventListener("input", this.onInput);
    textarea.addEventListener("focus", this.onFocus);
    textarea.addEventListener("blur", this.onBlur);
    root.ownerDocument.addEventListener("keydown", this.onUnfocusedKeyDown);
    root.ownerDocument.addEventListener("copy", this.onCopy);
    root.ownerDocument.addEventListener("paste", this.onPaste);
    root.addEventListener("pointerdown", this.onPointerDown);
    root.addEventListener("pointermove", this.onPointerMove);
    root.addEventListener("pointerup", this.onPointerRelease);
    root.addEventListener("pointercancel", this.onPointerCancel);
    root.addEventListener("lostpointercapture", this.onLostPointerCapture);
    root.addEventListener("contextmenu", this.onContextMenu);
    root.addEventListener("pointerup", this.onPointerFocus);
  }

  public focus(): void {
    this.textarea.focus({ preventScroll: true });
  }

  public isPassthroughMode(): boolean {
    return this.passthroughMode;
  }

  public setPassthroughMode(active: boolean): void {
    if (active === this.passthroughMode) return;
    this.stopRemappedBackspaceRepeat();
    this.browserOwnedShortcutKeys.clear();
    this.browserOwnedComposition = false;
    if (!active) this.pendingModifierPresses.clear();
    this.passthroughMode = active;
    this.onPassthroughModeChange?.(active);
  }

  /** Release every key already reported to the application. */
  public releasePressedKeys(): void {
    this.stopRemappedBackspaceRepeat();
    this.composing = false;
    this.browserOwnedShortcutKeys.clear();
    this.browserOwnedComposition = false;
    this.claimedPassthroughModifierKeys.clear();
    this.pendingModifierPresses.clear();
    this.releaseForwardedKeys();
  }

  /** Release an application-owned pointer while its last cell is still valid. */
  public releaseActivePointer(): void {
    this.finishActivePointer();
  }

  public destroy(): void {
    this.releasePressedKeys();
    this.setPassthroughMode(false);
    this.textarea.removeEventListener("keydown", this.onKeyDown);
    this.textarea.removeEventListener("keyup", this.onKeyUp);
    this.textarea.removeEventListener(
      "compositionstart",
      this.onCompositionStart,
    );
    this.textarea.removeEventListener("compositionend", this.onCompositionEnd);
    this.textarea.removeEventListener("input", this.onInput);
    this.textarea.removeEventListener("focus", this.onFocus);
    this.textarea.removeEventListener("blur", this.onBlur);
    this.root.ownerDocument.removeEventListener(
      "keydown",
      this.onUnfocusedKeyDown,
    );
    this.root.ownerDocument.removeEventListener("copy", this.onCopy);
    this.root.ownerDocument.removeEventListener("paste", this.onPaste);
    this.root.removeEventListener("pointerdown", this.onPointerDown);
    this.root.removeEventListener("pointermove", this.onPointerMove);
    this.root.removeEventListener("pointerup", this.onPointerRelease);
    this.root.removeEventListener("pointercancel", this.onPointerCancel);
    this.root.removeEventListener(
      "lostpointercapture",
      this.onLostPointerCapture,
    );
    this.root.removeEventListener("contextmenu", this.onContextMenu);
    this.root.removeEventListener("pointerup", this.onPointerFocus);
    this.contextMenu?.destroy();
    this.browserOwnedShortcutKeys.clear();
    this.browserOwnedComposition = false;
    this.clearActivePointer();
    this.textarea.blur();
    this.root.classList.remove("is-focused");
    this.focused = false;
  }

  /** Route a wheel event to an application mouse mode, or return false locally. */
  public handleWheel(event: WheelEvent): boolean {
    if (
      this.mouseTrackingMode() === 0 ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return false;
    }

    event.preventDefault();
    if (event.deltaY === 0) return true;
    const cell = this.hitTestCell?.(event.clientX, event.clientY);
    if (cell === undefined) return true;
    this.sendMouseReport({
      kind: event.deltaY < 0 ? "wheel-up" : "wheel-down",
      cell,
      modifiers: reportModifiers(event),
    });
    return true;
  }

  private readonly onPointerFocus = (event: PointerEvent): void => {
    // A browser-owned gesture must remain browser-owned through pointerup.
    // Focusing the hidden textarea here can collapse a Shift selection before
    // Chromium completes its native selection default action.
    if (event.button !== 0 || event.shiftKey || event.metaKey) return;
    const target = event.target;
    if (target !== null) {
      const closest = (
        target as unknown as {
          closest?: (selectors: string) => unknown;
        }
      ).closest;
      if (
        typeof closest === "function" &&
        closest.call(target, ".terminal-context-menu") !== null
      ) {
        return;
      }
    }
    if (shouldFocusAfterPointerUp(window.getSelection())) this.focus();
  };

  private readonly onFocus = (): void => {
    this.root.classList.add("is-focused");
    if (this.focused) return;
    this.focused = true;
    if (this.core.focusEvents?.() ?? false) {
      this.sendProtocol(focusReport(true));
    }
  };

  private readonly onBlur = (): void => {
    this.finishActivePointer();
    this.browserOwnedShortcutKeys.clear();
    this.browserOwnedComposition = false;
    this.releasePressedKeys();
    this.root.classList.remove("is-focused");
    if (!this.focused) return;
    this.focused = false;
    if (this.core.focusEvents?.() ?? false) {
      this.sendProtocol(focusReport(false));
    }
  };

  private readonly onCompositionStart = (): void => {
    this.composing = true;
    this.browserOwnedComposition = this.browserOwnedShortcutKeys.size > 0;
  };

  private readonly onCompositionEnd = (): void => {
    this.composing = false;
  };

  private readonly onInput = (event: InputEvent): void => {
    // `input` is the single commit path for composed text. Browsers emit
    // interim input events while composing and one final event afterwards.
    if (this.composing || event.isComposing) return;
    if (
      this.browserOwnedComposition ||
      this.browserOwnedShortcutKeys.size > 0
    ) {
      this.browserOwnedComposition = false;
      this.textarea.value = "";
      return;
    }
    if (this.textarea.value.length > 0) {
      this.send(
        pureTextSequence(
          this.textarea.value,
          this.core.keyboardEnhancementFlags?.() ?? 0,
        ),
      );
    }
    this.textarea.value = "";
  };

  private readonly onCopy = (event: ClipboardEvent): void => {
    if (event.defaultPrevented || !this.clipboardEventBelongsToTerminal(event)) {
      return;
    }
    const clipboard = event.clipboardData;
    const text = terminalSelectionText(
      this.root,
      this.root.ownerDocument.getSelection(),
    );
    if (clipboard === null || text === undefined) return;
    clipboard.setData("text/plain", text);
    event.preventDefault();
  };

  private readonly onPaste = (event: ClipboardEvent): void => {
    if (event.defaultPrevented || !this.clipboardEventBelongsToTerminal(event)) {
      return;
    }
    const clipboard = event.clipboardData;
    if (clipboard === null) return;
    const text = normalizeClipboardText(clipboard.getData("text/plain"));
    const images = Array.from(clipboard.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    event.preventDefault();
    if (text.length === 0 && images.length === 0) return;
    void this.paste(text, images).catch((error: unknown) => {
      this.onPasteError?.(
        error instanceof Error ? error.message : "Clipboard image paste failed.",
      );
    });
  };

  private clipboardEventBelongsToTerminal(event: ClipboardEvent): boolean {
    const document = this.root.ownerDocument;
    const target = event.composedPath()[0] ?? event.target;
    if (target === this.textarea || target === this.root) return true;
    if (target !== null && target !== document) {
      try {
        if (this.root.contains(target as Node)) return true;
      } catch {
        // Non-Node event targets cannot belong to the terminal subtree.
      }
    }
    if (
      target !== document &&
      target !== document.body &&
      target !== document.documentElement
    ) {
      return false;
    }
    const active = document.activeElement;
    if (active === this.textarea || active === this.root) return true;
    if (active !== null) {
      try {
        if (this.root.contains(active)) return true;
      } catch {
        // A non-Node active target cannot belong to the terminal subtree.
      }
    }
    if (
      active !== null &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      return false;
    }
    return selectionBelongsToTerminal(this.root, document.getSelection());
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (isPassthroughToggle(event)) {
      this.pendingModifierPresses.clear();
      this.contextMenu?.close();
      event.preventDefault();
      if (!event.repeat) this.setPassthroughMode(!this.passthroughMode);
      this.focus();
      return;
    }
    if (this.composing || event.isComposing) return;
    // A cancelled browser-owned dead-key composition must not suppress the
    // next unrelated keystroke. A committed composition's final input event
    // arrives before another keydown and consumes this marker in `onInput`.
    this.browserOwnedComposition = false;

    const altGraph = isAltGraph(event);
    if (altGraph) {
      // Windows exposes AltGr as a synthetic ControlLeft press followed by
      // AltRight. Neither half belongs to the PTY: discard the deferred
      // prelude once the browser identifies the chord as layout input.
      this.discardAltGraphPrelude();
    } else if (
      this.passthroughMode &&
      !event.code.startsWith("Control")
    ) {
      this.updateForwardedPassthroughModifiers(event, true);
    }
    if (
      !this.passthroughMode &&
      hasShortcutModifier(event) &&
      !altGraph
    ) {
      // A Shift press may have been buffered for report-all before this became
      // a browser-owned Ctrl/Alt/Super chord. Drop the whole pending prefix so
      // no fragment of the browser shortcut reaches the PTY on key release.
      this.pendingModifierPresses.clear();
      this.browserOwnedShortcutKeys.add(this.keyIdentity(event));
      return;
    }

    if (
      (event.key === "ContextMenu" && !hasShortcutModifier(event)) ||
      (event.key === "F10" &&
        event.shiftKey &&
        !hasShortcutModifier(event))
    ) {
      this.pendingModifierPresses.clear();
      event.preventDefault();
      const bounds = this.root.getBoundingClientRect();
      this.contextMenu?.open(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2,
      );
      return;
    }

    const heldRepeat = this.remappedBackspaceRepeat;
    if (
      event.repeat &&
      heldRepeat !== undefined &&
      event.code === heldRepeat.code
    ) {
      event.preventDefault();
      const duplicateSynthetic =
        heldRepeat.lastSyntheticAt !== undefined &&
        Date.now() - heldRepeat.lastSyntheticAt <
          REMAPPED_BACKSPACE_REPEAT_INTERVAL_MS / 2;
      this.stopRemappedBackspaceRepeat();
      if (!duplicateSynthetic) this.send(heldRepeat.repeatSequence);
      return;
    }

    const keyboardFlags = this.core.keyboardEnhancementFlags?.() ?? 0;
    const modifierCode = kittyModifierCode(event);
    if (modifierCode === undefined) this.flushPendingModifierPresses();
    const sequence = keyToSequence(
      event,
      this.core.cursorKeysApp(),
      keyboardFlags,
    );
    if (sequence === undefined) {
      if (
        this.passthroughMode &&
        hasShortcutModifier(event) &&
        !altGraph &&
        (modifierCode === undefined || !event.code.startsWith("Control"))
      ) {
        event.preventDefault();
        if (modifierCode !== undefined) {
          this.claimedPassthroughModifierKeys.add(this.keyIdentity(event));
        }
      }
      return;
    }

    if (
      modifierCode !== undefined &&
      (keyboardFlags & KEYBOARD_REPORT_ALL_KEYS) !== 0
    ) {
      const identity = this.keyIdentity(event);
      // ControlLeft may be the first, not-yet-identifiable half of AltGr on
      // Windows. Defer it without cancelling the browser's layout handling.
      if (!event.code.startsWith("Control")) {
        event.preventDefault();
        if (this.passthroughMode) {
          this.claimedPassthroughModifierKeys.add(identity);
        }
      }
      if (event.repeat) {
        this.pendingModifierPresses
          .get(identity)
          ?.repeatSequences.push(sequence);
      } else {
        this.pendingModifierPresses.set(identity, {
          flags: keyboardFlags,
          forceTypedRelease: false,
          passthroughMode: this.passthroughMode,
          repeatSequences: [],
          sequence,
          stroke: copyKeyStroke(event),
        });
      }
      return;
    }

    event.preventDefault();
    this.send(sequence);
    if (!event.repeat && (keyboardFlags & KEYBOARD_REPORT_EVENTS) !== 0) {
      this.forwardedKeyPresses.set(this.keyIdentity(event), {
        forceTypedRelease: hasShortcutModifier(event),
        passthroughMode: this.passthroughMode,
        stroke: copyKeyStroke(event),
      });
    }
    if (
      event.key === "Backspace" &&
      !event.repeat &&
      event.code.length > 0 &&
      event.code !== "Backspace"
    ) {
      this.startRemappedBackspaceRepeat(
        event.code,
        keyToSequence(
          { ...copyKeyStroke(event), repeat: true },
          this.core.cursorKeysApp(),
          keyboardFlags,
          "repeat",
        ) ?? sequence,
      );
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    if (event.code === this.remappedBackspaceRepeat?.code) {
      this.stopRemappedBackspaceRepeat();
    }

    const identity = this.keyIdentity(event);
    const claimedModifier =
      this.claimedPassthroughModifierKeys.delete(identity);
    if (isAltGraph(event)) {
      this.discardAltGraphPrelude();
    } else {
      this.updateForwardedPassthroughModifiers(
        event,
        this.passthroughMode,
      );
    }
    this.browserOwnedShortcutKeys.delete(identity);
    const pending = this.pendingModifierPresses.get(identity);
    if (pending !== undefined) {
      event.preventDefault();
      // Preserve physical press ordering when multiple modifiers are held
      // without a non-modifier key. Flush every pending press before reporting
      // whichever modifier was released first.
      this.flushPendingModifierPresses();
    }

    const pressed = this.forwardedKeyPresses.get(identity);
    if (pressed === undefined) {
      if (claimedModifier) event.preventDefault();
      return;
    }
    this.forwardedKeyPresses.delete(identity);

    const released: KeyStroke = {
      ...copyKeyStroke(event),
      key: pressed.stroke.key,
      code: pressed.stroke.code ?? event.code,
      altKey: pressed.stroke.altKey,
      ctrlKey: pressed.stroke.ctrlKey,
      metaKey: pressed.stroke.metaKey,
      shiftKey: pressed.passthroughMode
        ? pressed.stroke.shiftKey
        : event.shiftKey,
    };
    const sequence = keyToSequence(
      released,
      this.core.cursorKeysApp(),
      this.core.keyboardEnhancementFlags?.() ?? 0,
      "release",
      pressed.forceTypedRelease,
    );
    if (sequence === undefined) return;
    event.preventDefault();
    this.send(sequence);
  };

  private keyIdentity(event: Pick<KeyStroke, "code" | "key">): string {
    return event.code !== undefined && event.code.length > 0
      ? `code:${event.code}`
      : `key:${event.key}`;
  }

  private flushPendingModifierPresses(): void {
    for (const [identity, pending] of this.pendingModifierPresses) {
      this.send(pending.sequence);
      for (const repeatSequence of pending.repeatSequences) {
        this.send(repeatSequence);
      }
      if ((pending.flags & KEYBOARD_REPORT_EVENTS) !== 0) {
        this.forwardedKeyPresses.set(identity, pending);
      }
    }
    this.pendingModifierPresses.clear();
  }

  private discardAltGraphPrelude(): void {
    this.browserOwnedShortcutKeys.clear();
    this.browserOwnedComposition = false;
    for (const identity of this.claimedPassthroughModifierKeys) {
      if (
        identity.includes("Control") ||
        identity.includes("Alt")
      ) {
        this.claimedPassthroughModifierKeys.delete(identity);
      }
    }
    for (const [identity, pending] of this.pendingModifierPresses) {
      const code = pending.stroke.code ?? "";
      if (code.startsWith("Control") || code.startsWith("Alt")) {
        this.pendingModifierPresses.delete(identity);
      }
    }
  }

  private updateForwardedPassthroughModifiers(
    event: Pick<KeyStroke, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">,
    allowEnable: boolean,
  ): void {
    const pressedKeys = [
      ...this.forwardedKeyPresses.values(),
      ...this.pendingModifierPresses.values(),
    ];
    for (const pressed of pressedKeys) {
      if (!pressed.passthroughMode) continue;
      pressed.stroke = {
        ...pressed.stroke,
        altKey: allowEnable
          ? event.altKey
          : pressed.stroke.altKey && event.altKey,
        ctrlKey: allowEnable
          ? event.ctrlKey
          : pressed.stroke.ctrlKey && event.ctrlKey,
        metaKey: allowEnable
          ? event.metaKey
          : pressed.stroke.metaKey && event.metaKey,
        shiftKey: allowEnable
          ? event.shiftKey
          : pressed.stroke.shiftKey && event.shiftKey,
      };
    }
  }

  private releaseForwardedKeys(): void {
    const pressedEntries = Array.from(this.forwardedKeyPresses.entries());
    if (pressedEntries.length === 0) return;
    this.forwardedKeyPresses.clear();

    const trackedModifiers = new Set(
      pressedEntries
        .map(([, pressed]) => pressed.stroke.code)
        .filter(
          (code): code is string =>
            code !== undefined && KITTY_MODIFIER_CODES[code] !== undefined,
        ),
    );
    const deriveModifiers = trackedModifiers.size > 0;
    const flags = this.core.keyboardEnhancementFlags?.() ?? 0;

    for (const [, pressed] of pressedEntries.reverse()) {
      const code = pressed.stroke.code;
      if (code !== undefined) trackedModifiers.delete(code);
      const released: KeyStroke = {
        ...pressed.stroke,
        repeat: false,
        ...(deriveModifiers
          ? {
              shiftKey:
                trackedModifiers.has("ShiftLeft") ||
                trackedModifiers.has("ShiftRight"),
              ctrlKey:
                trackedModifiers.has("ControlLeft") ||
                trackedModifiers.has("ControlRight"),
              altKey:
                trackedModifiers.has("AltLeft") ||
                trackedModifiers.has("AltRight"),
              metaKey:
                trackedModifiers.has("MetaLeft") ||
                trackedModifiers.has("MetaRight"),
            }
          : {}),
      };
      const sequence = keyToSequence(
        released,
        this.core.cursorKeysApp(),
        flags,
        "release",
        pressed.forceTypedRelease,
      );
      if (sequence !== undefined) this.send(sequence);
    }
  }

  private startRemappedBackspaceRepeat(
    code: string,
    repeatSequence: string,
  ): void {
    this.stopRemappedBackspaceRepeat();
    const repeat: RemappedBackspaceRepeat = {
      code,
      repeatSequence,
      delay: undefined,
      interval: undefined,
      lastSyntheticAt: undefined,
    };
    repeat.delay = setTimeout(() => {
      if (this.remappedBackspaceRepeat !== repeat) return;
      repeat.delay = undefined;
      repeat.lastSyntheticAt = Date.now();
      this.send(repeat.repeatSequence);
      repeat.interval = setInterval(() => {
        if (this.remappedBackspaceRepeat !== repeat) return;
        repeat.lastSyntheticAt = Date.now();
        this.send(repeat.repeatSequence);
      }, REMAPPED_BACKSPACE_REPEAT_INTERVAL_MS);
    }, REMAPPED_BACKSPACE_REPEAT_DELAY_MS);
    this.remappedBackspaceRepeat = repeat;
  }

  private stopRemappedBackspaceRepeat(): void {
    const repeat = this.remappedBackspaceRepeat;
    this.remappedBackspaceRepeat = undefined;
    if (repeat?.delay !== undefined) clearTimeout(repeat.delay);
    if (repeat?.interval !== undefined) clearInterval(repeat.interval);
  }

  private readonly onUnfocusedKeyDown = (event: KeyboardEvent): void => {
    if (event.target === this.textarea || event.defaultPrevented) return;

    if (isPassthroughToggle(event)) {
      this.contextMenu?.close();
      event.preventDefault();
      if (!event.repeat) this.setPassthroughMode(!this.passthroughMode);
      this.focus();
      return;
    }

    if (
      this.composing ||
      event.isComposing ||
      !this.passthroughMode ||
      !hasShortcutModifier(event)
    ) {
      return;
    }

    const document = this.root.ownerDocument;
    const active = document.activeElement;
    const activeBelongsToTerminal =
      active !== null &&
      (this.root.contains(active) ||
        this.ownedKeyboardRoots.some((owner) => owner.contains(active)));
    if (
      active !== null &&
      active !== document.body &&
      active !== document.documentElement &&
      !activeBelongsToTerminal
    ) {
      return;
    }
    if (
      !activeBelongsToTerminal &&
      !selectionBelongsToTerminal(this.root, document.getSelection())
    ) {
      return;
    }

    this.contextMenu?.close();
    this.focus();
    this.onKeyDown(event);
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType !== "mouse" || this.activePointer !== undefined) {
      return;
    }

    // Secondary click always belongs to the local clipboard menu, even when
    // an application has enabled DEC mouse reporting.
    if (event.button !== 0) {
      if (event.button === 2) event.preventDefault();
      return;
    }

    const trackingMode = this.mouseTrackingMode();
    if (event.shiftKey) {
      if (trackingMode !== 0 && event.button === 0) {
        prepareNativeSelection(this.root, event.clientX, event.clientY);
      }
      return;
    }
    if (event.metaKey || trackingMode === 0) return;

    // Mouse mode owns every unmodified pointer gesture, including pixels that
    // cannot map to a reportable cell (for example an outgoing animated row).
    event.preventDefault();
    const button = terminalMouseButton(event.button);
    const cell = this.hitTestCell?.(event.clientX, event.clientY);
    if (button === undefined || cell === undefined) return;
    const modifiers = reportModifiers(event);
    const encoded = this.encodeMouseReport({
      kind: "press",
      button,
      cell,
      modifiers,
    });
    if (encoded === undefined) return;

    this.focus();
    this.activePointer = {
      button,
      pointerId: event.pointerId,
      lastCell: cell,
      lastModifiers: modifiers,
    };
    try {
      this.root.setPointerCapture(event.pointerId);
    } catch {
      // Capture can fail if the browser has already cancelled the pointer.
    }
    this.send(encoded);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const active = this.activePointer;
    if (active === undefined || active.pointerId !== event.pointerId) return;

    event.preventDefault();
    if (
      this.mouseTrackingMode() !== 1002 ||
      (event.buttons & buttonMask(active.button)) === 0
    ) {
      return;
    }

    const cell = this.hitTestCell?.(event.clientX, event.clientY);
    if (cell === undefined) return;
    const modifiers = reportModifiers(event);
    if (
      cell.column === active.lastCell.column &&
      cell.row === active.lastCell.row &&
      modifiers.altKey === active.lastModifiers.altKey &&
      modifiers.ctrlKey === active.lastModifiers.ctrlKey
    ) {
      return;
    }
    if (
      !this.sendMouseReport({
        kind: "move",
        button: active.button,
        cell,
        modifiers,
      })
    ) {
      return;
    }
    active.lastCell = cell;
    active.lastModifiers = modifiers;
  };

  private readonly onPointerRelease = (event: PointerEvent): void => {
    if (this.activePointer?.pointerId !== event.pointerId) return;
    event.preventDefault();
    this.finishActivePointer(event);
  };

  private readonly onPointerCancel = (event: PointerEvent): void => {
    if (this.activePointer?.pointerId !== event.pointerId) return;
    this.finishActivePointer(event);
  };

  private readonly onLostPointerCapture = (event: PointerEvent): void => {
    if (this.activePointer?.pointerId !== event.pointerId) return;
    this.finishActivePointer(event);
  };

  private readonly onContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
    this.finishActivePointer();
    this.contextMenu?.open(event.clientX, event.clientY);
  };

  private finishActivePointer(event?: PointerEvent): void {
    const active = this.activePointer;
    if (active === undefined) return;

    const hit =
      event === undefined
        ? undefined
        : this.hitTestCell?.(event.clientX, event.clientY);
    const modifiers =
      event === undefined ? active.lastModifiers : reportModifiers(event);
    const report: TerminalMouseReport = {
      kind: "release",
      button: active.button,
      cell: hit ?? active.lastCell,
      modifiers,
    };
    let encoded = this.encodeMouseReport(report);
    if (encoded === undefined && hit !== undefined) {
      encoded = this.encodeMouseReport({
        ...report,
        cell: active.lastCell,
        modifiers: active.lastModifiers,
      });
    }

    this.activePointer = undefined;
    if (encoded !== undefined) this.send(encoded);
    try {
      if (this.root.hasPointerCapture(active.pointerId)) {
        this.root.releasePointerCapture(active.pointerId);
      }
    } catch {
      // Capture may already have been released by browser cancellation.
    }
  }

  private clearActivePointer(): void {
    const active = this.activePointer;
    this.activePointer = undefined;
    if (active === undefined) return;
    try {
      if (this.root.hasPointerCapture(active.pointerId)) {
        this.root.releasePointerCapture(active.pointerId);
      }
    } catch {
      // The element may no longer participate in pointer capture on teardown.
    }
  }

  private mouseTrackingMode(): 0 | 1000 | 1002 {
    return this.core.mouseTracking?.() ?? 0;
  }

  private encodeMouseReport(
    report: TerminalMouseReport,
  ): EncodedTerminalInput | undefined {
    if (this.mouseTrackingMode() === 0) return undefined;
    return encodeMouseReport(report, this.core.mouseSgr?.() ?? false, {
      cols: this.core.getCols(),
      rows: this.core.getRows(),
    });
  }

  private sendMouseReport(report: TerminalMouseReport): boolean {
    const encoded = this.encodeMouseReport(report);
    if (encoded === undefined) return false;
    this.send(encoded);
    return true;
  }
}
