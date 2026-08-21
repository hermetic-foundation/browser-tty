import type { TerminalCore } from "@wterm/core";
import {
  TerminalContextMenu,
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
};

const APPLICATION_NAVIGATION: Readonly<Record<string, string>> = {
  ArrowUp: "\u001bOA",
  ArrowDown: "\u001bOB",
  ArrowRight: "\u001bOC",
  ArrowLeft: "\u001bOD",
  Home: "\u001bOH",
  End: "\u001bOF",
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
};

const KEYBOARD_DISAMBIGUATE = 0x01;
const KEYBOARD_REPORT_EVENTS = 0x02;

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

const REMAPPED_BACKSPACE_REPEAT_DELAY_MS = 500;
const REMAPPED_BACKSPACE_REPEAT_INTERVAL_MS = 33;

interface RemappedBackspaceRepeat {
  readonly code: string;
  readonly sequence: string;
  delay: ReturnType<typeof setTimeout> | undefined;
  interval: ReturnType<typeof setInterval> | undefined;
  lastSyntheticAt: number | undefined;
}

export function isAltGraph(event: KeyStroke): boolean {
  return event.getModifierState?.("AltGraph") === true;
}

export function isPlainInterrupt(event: KeyStroke): boolean {
  return (
    event.key.toLowerCase() === "c" &&
    event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.shiftKey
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

export function keyToSequence(
  event: KeyStroke,
  applicationCursorKeys = false,
  keyboardEnhancementFlags = 0,
): string | undefined {
  // AltGraph is commonly reported as Ctrl+Alt. Let the browser perform its
  // keyboard-layout mapping and deliver the resulting text through `input`.
  if (isAltGraph(event)) return undefined;

  if (
    event.key === "Enter" &&
    (keyboardEnhancementFlags & KEYBOARD_DISAMBIGUATE) !== 0 &&
    (event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      (event.repeat === true &&
        (keyboardEnhancementFlags & KEYBOARD_REPORT_EVENTS) !== 0))
  ) {
    const modifier =
      1 +
      (event.shiftKey ? 1 : 0) +
      (event.altKey ? 2 : 0) +
      (event.ctrlKey ? 4 : 0) +
      (event.metaKey ? 8 : 0);
    const eventType =
      event.repeat === true &&
      (keyboardEnhancementFlags & KEYBOARD_REPORT_EVENTS) !== 0
        ? ":2"
        : "";
    return `\u001b[13;${modifier}${eventType}u`;
  }

  if (event.ctrlKey && !event.metaKey && !event.altKey) {
    if (event.key === " " || event.key === "@") return "\u0000";
    if (event.key.length === 1) {
      const codePoint = event.key.toLowerCase().charCodeAt(0);
      if (codePoint >= 97 && codePoint <= 122) {
        return String.fromCharCode(codePoint - 96);
      }
    }
    if (event.key === "[") return "\u001b";
    if (event.key === "\\") return "\u001c";
    if (event.key === "]") return "\u001d";
    if (event.key === "^") return "\u001e";
    if (event.key === "_") return "\u001f";
    if (event.key === "?") return "\u007f";
  }

  if (event.key === "Tab" && event.shiftKey) return "\u001b[Z";

  const fixed = FIXED_KEYS[event.key];
  if (fixed !== undefined) return event.altKey ? `\u001b${fixed}` : fixed;

  const navigation = applicationCursorKeys
    ? APPLICATION_NAVIGATION[event.key]
    : NORMAL_NAVIGATION[event.key];
  if (navigation !== undefined) {
    return event.altKey ? `\u001b${navigation}` : navigation;
  }

  if (event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
    return event.altKey ? `\u001b${event.key}` : event.key;
  }

  return undefined;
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
  readonly paste?: (text: string, images: readonly Blob[]) => Promise<void> | void;
  readonly onPasteError?: (message: string) => void;
  readonly copyNewSessionAddress?: (
    clipboard: TerminalClipboard,
  ) => Promise<void>;
  readonly openNewSession?: () => Promise<void>;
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
  private activePointer: ActivePointer | undefined;
  private readonly hitTestCell:
    | ((clientX: number, clientY: number) => TerminalCell | undefined)
    | undefined;
  private readonly sendProtocol: (data: EncodedTerminalInput) => void;
  private readonly paste: (text: string, images: readonly Blob[]) => Promise<void>;
  private readonly onPasteError: ((message: string) => void) | undefined;
  private readonly contextMenu: TerminalContextMenu | undefined;
  private remappedBackspaceRepeat: RemappedBackspaceRepeat | undefined;

  public constructor(
    private readonly root: HTMLElement,
    private readonly textarea: HTMLTextAreaElement,
    private readonly core: TerminalInputCore,
    private readonly send: (data: EncodedTerminalInput) => void,
    options: TerminalInputOptions = {},
  ) {
    this.hitTestCell = options.hitTestCell;
    this.sendProtocol = options.sendProtocol ?? send;
    this.onPasteError = options.onPasteError;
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
        focusTerminal: () => this.focus(),
        ...(options.copyNewSessionAddress === undefined
          ? {}
          : { onCopyNewSessionAddress: options.copyNewSessionAddress }),
        ...(options.openNewSession === undefined
          ? {}
          : { onOpenNewSession: options.openNewSession }),
        onPaste: this.paste,
      });
    }
    textarea.addEventListener("keydown", this.onKeyDown);
    textarea.addEventListener("keyup", this.onKeyUp);
    textarea.addEventListener("paste", this.onPaste);
    textarea.addEventListener("compositionstart", this.onCompositionStart);
    textarea.addEventListener("compositionend", this.onCompositionEnd);
    textarea.addEventListener("input", this.onInput);
    textarea.addEventListener("focus", this.onFocus);
    textarea.addEventListener("blur", this.onBlur);
    root.ownerDocument.addEventListener("keydown", this.onUnfocusedKeyDown);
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

  /** Release an application-owned pointer while its last cell is still valid. */
  public releaseActivePointer(): void {
    this.finishActivePointer();
  }

  public destroy(): void {
    this.textarea.removeEventListener("keydown", this.onKeyDown);
    this.textarea.removeEventListener("keyup", this.onKeyUp);
    this.textarea.removeEventListener("paste", this.onPaste);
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
    this.stopRemappedBackspaceRepeat();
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
    this.stopRemappedBackspaceRepeat();
    this.root.classList.remove("is-focused");
    if (!this.focused) return;
    this.focused = false;
    if (this.core.focusEvents?.() ?? false) {
      this.sendProtocol(focusReport(false));
    }
  };

  private readonly onCompositionStart = (): void => {
    this.composing = true;
  };

  private readonly onCompositionEnd = (): void => {
    this.composing = false;
  };

  private readonly onInput = (event: InputEvent): void => {
    // `input` is the single commit path for composed text. Browsers emit
    // interim input events while composing and one final event afterwards.
    if (this.composing || event.isComposing) return;
    if (this.textarea.value.length > 0) this.send(this.textarea.value);
    this.textarea.value = "";
  };

  private readonly onPaste = (event: ClipboardEvent): void => {
    event.preventDefault();
    const text = event.clipboardData?.getData("text/plain") ?? "";
    const images = Array.from(event.clipboardData?.items ?? [])
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (text.length === 0 && images.length === 0) return;
    void this.paste(text, images).catch((error: unknown) => {
      this.onPasteError?.(
        error instanceof Error ? error.message : "Clipboard image paste failed.",
      );
    });
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (this.composing || event.isComposing) return;

    if (
      event.key === "ContextMenu" ||
      (event.key === "F10" && event.shiftKey)
    ) {
      event.preventDefault();
      const bounds = this.root.getBoundingClientRect();
      this.contextMenu?.open(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2,
      );
      return;
    }

    const key = event.key.toLowerCase();
    // Keep the conventional copy chord distinct from an unshifted interrupt.
    if (
      event.ctrlKey &&
      event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      key === "c"
    ) {
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "v") return;
    if (event.metaKey && !event.ctrlKey && !event.altKey) return;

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
      if (!duplicateSynthetic) this.send(heldRepeat.sequence);
      return;
    }

    const sequence = keyToSequence(
      event,
      this.core.cursorKeysApp(),
      this.core.keyboardEnhancementFlags?.() ?? 0,
    );
    if (sequence === undefined) return;

    event.preventDefault();
    this.send(sequence);
    if (
      event.key === "Backspace" &&
      !event.repeat &&
      event.code.length > 0 &&
      event.code !== "Backspace"
    ) {
      this.startRemappedBackspaceRepeat(event.code, sequence);
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    if (event.code === this.remappedBackspaceRepeat?.code) {
      this.stopRemappedBackspaceRepeat();
    }
  };

  private startRemappedBackspaceRepeat(code: string, sequence: string): void {
    this.stopRemappedBackspaceRepeat();
    const repeat: RemappedBackspaceRepeat = {
      code,
      sequence,
      delay: undefined,
      interval: undefined,
      lastSyntheticAt: undefined,
    };
    repeat.delay = setTimeout(() => {
      if (this.remappedBackspaceRepeat !== repeat) return;
      repeat.delay = undefined;
      repeat.lastSyntheticAt = Date.now();
      this.send(sequence);
      repeat.interval = setInterval(() => {
        if (this.remappedBackspaceRepeat !== repeat) return;
        repeat.lastSyntheticAt = Date.now();
        this.send(sequence);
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
    if (
      event.defaultPrevented ||
      this.composing ||
      event.isComposing ||
      event.target === this.textarea ||
      !isPlainInterrupt(event)
    ) {
      return;
    }

    const document = this.root.ownerDocument;
    const active = document.activeElement;
    if (
      active !== null &&
      active !== document.body &&
      active !== document.documentElement &&
      !this.root.contains(active)
    ) {
      return;
    }
    if (!selectionBelongsToTerminal(this.root, document.getSelection())) return;

    event.preventDefault();
    this.focus();
    this.send("\u0003");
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
