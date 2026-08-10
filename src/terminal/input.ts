import type { TerminalCore } from "@wterm/core";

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

export interface KeyStroke {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  getModifierState?: (keyArg: string) => boolean;
}

export function isAltGraph(event: KeyStroke): boolean {
  return event.getModifierState?.("AltGraph") === true;
}

export function shouldFocusAfterPointerUp(
  selection: Pick<Selection, "isCollapsed"> | null | undefined,
): boolean {
  return selection?.isCollapsed ?? true;
}

export function keyToSequence(
  event: KeyStroke,
  applicationCursorKeys = false,
): string | undefined {
  // AltGraph is commonly reported as Ctrl+Alt. Let the browser perform its
  // keyboard-layout mapping and deliver the resulting text through `input`.
  if (isAltGraph(event)) return undefined;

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

export class TerminalInput {
  private composing = false;

  public constructor(
    private readonly root: HTMLElement,
    private readonly textarea: HTMLTextAreaElement,
    private readonly core: TerminalCore,
    private readonly send: (data: string) => void,
  ) {
    textarea.addEventListener("keydown", this.onKeyDown);
    textarea.addEventListener("paste", this.onPaste);
    textarea.addEventListener("compositionstart", this.onCompositionStart);
    textarea.addEventListener("compositionend", this.onCompositionEnd);
    textarea.addEventListener("input", this.onInput);
    textarea.addEventListener("focus", this.onFocus);
    textarea.addEventListener("blur", this.onBlur);
    root.addEventListener("pointerup", this.onPointerUp);
  }

  public focus(): void {
    this.textarea.focus({ preventScroll: true });
  }

  public destroy(): void {
    this.textarea.removeEventListener("keydown", this.onKeyDown);
    this.textarea.removeEventListener("paste", this.onPaste);
    this.textarea.removeEventListener(
      "compositionstart",
      this.onCompositionStart,
    );
    this.textarea.removeEventListener("compositionend", this.onCompositionEnd);
    this.textarea.removeEventListener("input", this.onInput);
    this.textarea.removeEventListener("focus", this.onFocus);
    this.textarea.removeEventListener("blur", this.onBlur);
    this.root.removeEventListener("pointerup", this.onPointerUp);
  }

  private readonly onPointerUp = (): void => {
    if (shouldFocusAfterPointerUp(window.getSelection())) this.focus();
  };

  private readonly onFocus = (): void => {
    this.root.classList.add("is-focused");
  };

  private readonly onBlur = (): void => {
    this.root.classList.remove("is-focused");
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
    if (text.length === 0) return;
    this.send(preparePaste(text, this.core.bracketedPaste()));
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (this.composing || event.isComposing) return;

    const key = event.key.toLowerCase();
    const selection = window.getSelection()?.toString() ?? "";
    if ((event.ctrlKey || event.metaKey) && key === "c" && selection.length > 0) {
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "v") return;
    if (event.metaKey && !event.ctrlKey && !event.altKey) return;

    const sequence = keyToSequence(event, this.core.cursorKeysApp());
    if (sequence === undefined) return;

    event.preventDefault();
    this.send(sequence);
  };
}
