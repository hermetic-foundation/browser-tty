export interface TerminalClipboard {
  readText(): Promise<string>;
  writeText(text: string): Promise<void>;
  read?(): Promise<readonly TerminalClipboardItem[]>;
}

export interface TerminalClipboardItem {
  readonly types: readonly string[];
  getType(type: string): Promise<Blob>;
}

type ContextMenuKey = Pick<
  KeyboardEvent,
  "altKey" | "ctrlKey" | "key" | "metaKey"
>;

type TerminalSelection = Pick<
  Selection,
  "anchorNode" | "focusNode" | "isCollapsed" | "toString"
> &
  Partial<Pick<Selection, "getRangeAt" | "rangeCount">>;

type ClipboardTextFormatting = "normalized" | "unaltered";

/**
 * Remove presentation whitespace without changing logical line boundaries.
 *
 * Blank lines do not constrain the margin. The smallest leading space/tab
 * count across nonblank lines is removed from each one, preserving indentation
 * beyond that margin. Line endings are normalized to LF so adjacent lone CR/LF
 * separators cannot merge after a whitespace-only line is emptied.
 */
export function normalizeClipboardText(text: string): string {
  const lines = text.split(/\r\n|[\r\n]/u);
  let margin: number | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").replace(
      /[\t\p{Zs}\uFEFF]+$/u,
      "",
    );
    lines[index] = line;
    if (line.length === 0) continue;
    const indentation = /^[ \t]*/u.exec(line)?.[0].length ?? 0;
    margin =
      margin === undefined ? indentation : Math.min(margin, indentation);
  }

  if (margin !== undefined && margin > 0) {
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (line.length > 0) lines[index] = line.slice(margin);
    }
  }

  return lines.join("\n");
}

export function isContextMenuNavigationKey(event: ContextMenuKey): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey) return false;
  return (
    event.key === "Escape" ||
    event.key === "ArrowDown" ||
    event.key === "ArrowUp"
  );
}

export function terminalSelectionText(
  root: Pick<HTMLElement, "contains">,
  selection: TerminalSelection | null,
): string | undefined {
  const text = unalteredTerminalSelectionText(root, selection);
  return text === undefined ? undefined : normalizeClipboardText(text);
}

/** Reconstruct visual terminal rows because absolutely positioned row nodes
 * are flattened by Chromium's Selection.toString(). */
export function unalteredTerminalSelectionText(
  root: Pick<HTMLElement, "contains">,
  selection: TerminalSelection | null,
): string | undefined {
  if (
    selection === null ||
    selection.isCollapsed ||
    selection.anchorNode === null ||
    selection.focusNode === null ||
    !root.contains(selection.anchorNode) ||
    !root.contains(selection.focusNode)
  ) {
    return undefined;
  }

  let text: string | undefined;
  if (
    selection.rangeCount !== undefined &&
    selection.rangeCount > 0 &&
    selection.getRangeAt !== undefined
  ) {
    try {
      const fragment = selection.getRangeAt(0).cloneContents();
      const rows = fragment.querySelectorAll<HTMLElement>(
        ".terminal-row[data-row]",
      );
      if (rows.length > 0) {
        text = Array.from(rows, (row) => row.textContent ?? "").join("\n");
      }
    } catch {
      // A live selection can become stale while terminal rows are repainted.
      // Its browser serialization remains the safest available fallback.
    }
  }
  text ??= selection.toString();
  if (text.length === 0) return undefined;
  return text;
}

export interface TerminalContextMenuOptions {
  readonly clipboard?: TerminalClipboard;
  readonly canOpenAppearanceProfileSelector?: () => boolean;
  readonly focusTerminal: () => void;
  readonly onCopyNewSessionAddress?: (
    clipboard: TerminalClipboard,
  ) => Promise<void>;
  readonly openAppearanceProfileSelector?: () => void;
  readonly onOpenNewSession?: () => Promise<void>;
  readonly onPaste: (text: string, images: readonly Blob[]) => Promise<void> | void;
}

export class TerminalContextMenu {
  private readonly menu: HTMLElement;
  private readonly copyButton: HTMLButtonElement;
  private readonly copyWithoutFormattingButton: HTMLButtonElement;
  private readonly pasteButton: HTMLButtonElement;
  private readonly pasteWithoutFormattingButton: HTMLButtonElement;
  private readonly appearanceButton: HTMLButtonElement;
  private readonly openNewSessionButton: HTMLButtonElement;
  private readonly newSessionButton: HTMLButtonElement;
  private readonly status: HTMLElement;
  private destroyed = false;

  public constructor(
    private readonly root: HTMLElement,
    private readonly options: TerminalContextMenuOptions,
  ) {
    const document = root.ownerDocument;
    this.menu = document.createElement("div");
    this.menu.className = "terminal-context-menu";
    this.menu.dataset.testid = "terminal-context-menu";
    this.menu.setAttribute("role", "menu");
    this.menu.setAttribute("aria-label", "Terminal actions");
    this.menu.hidden = true;

    this.copyButton = this.makeItem("Copy", this.copy);
    this.copyWithoutFormattingButton = this.makeItem(
      "Copy without formatting",
      this.copyWithoutFormatting,
    );
    this.pasteButton = this.makeItem("Paste", this.paste);
    this.pasteWithoutFormattingButton = this.makeItem(
      "Paste without formatting",
      this.pasteWithoutFormatting,
    );
    this.appearanceButton = this.makeItem(
      "Choose appearance profile…",
      this.openAppearanceProfileSelector,
    );
    this.openNewSessionButton = this.makeItem(
      "Open new session in new tab",
      this.openNewSession,
    );
    this.newSessionButton = this.makeItem(
      "Copy new session address",
      this.copyNewSessionAddress,
    );
    this.status = document.createElement("div");
    this.status.className = "terminal-context-menu-status";
    this.status.setAttribute("role", "status");
    this.status.setAttribute("aria-live", "polite");
    this.menu.append(
      this.copyButton,
      this.copyWithoutFormattingButton,
      this.pasteButton,
      this.pasteWithoutFormattingButton,
      this.appearanceButton,
      this.openNewSessionButton,
      this.newSessionButton,
      this.status,
    );
    root.append(this.menu);

    document.addEventListener("pointerdown", this.onDocumentPointerDown, true);
    document.addEventListener("keydown", this.onDocumentKeyDown, true);
    document.defaultView?.addEventListener("resize", this.close);
    root.addEventListener("wheel", this.close);
  }

  public open(clientX: number, clientY: number): void {
    if (this.destroyed) return;
    const selection = this.root.ownerDocument.getSelection();
    const copyDisabled =
      this.options.clipboard === undefined ||
      unalteredTerminalSelectionText(this.root, selection) === undefined;
    this.copyButton.disabled = copyDisabled;
    this.copyWithoutFormattingButton.disabled = copyDisabled;
    this.pasteButton.disabled = this.options.clipboard === undefined;
    this.pasteWithoutFormattingButton.disabled =
      this.options.clipboard === undefined;
    this.appearanceButton.disabled = !this.canOpenAppearanceProfileSelector();
    this.openNewSessionButton.disabled =
      this.options.onOpenNewSession === undefined;
    this.newSessionButton.disabled =
      this.options.clipboard === undefined ||
      this.options.onCopyNewSessionAddress === undefined;
    this.status.textContent =
      this.options.clipboard === undefined ? "Clipboard access unavailable" : "";
    this.menu.hidden = false;

    const bounds = this.root.getBoundingClientRect();
    this.menu.style.left = `${Math.max(0, clientX - bounds.left)}px`;
    this.menu.style.top = `${Math.max(0, clientY - bounds.top)}px`;
    requestAnimationFrame(() => {
      if (this.menu.hidden) return;
      const menuBounds = this.menu.getBoundingClientRect();
      this.menu.style.left = `${Math.max(
        0,
        Math.min(clientX - bounds.left, bounds.width - menuBounds.width),
      )}px`;
      this.menu.style.top = `${Math.max(
        0,
        Math.min(clientY - bounds.top, bounds.height - menuBounds.height),
      )}px`;
    });
    this.enabledItems()[0]?.focus({ preventScroll: true });
  }

  public close = (): void => {
    if (this.menu.hidden) return;
    this.menu.hidden = true;
    this.status.textContent = "";
  };

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.menu.hidden = true;
    const document = this.root.ownerDocument;
    document.removeEventListener("pointerdown", this.onDocumentPointerDown, true);
    document.removeEventListener("keydown", this.onDocumentKeyDown, true);
    document.defaultView?.removeEventListener("resize", this.close);
    this.root.removeEventListener("wheel", this.close);
    this.menu.remove();
  }

  private makeItem(
    label: string,
    activate: () => Promise<void> | void,
  ): HTMLButtonElement {
    const button = this.root.ownerDocument.createElement("button");
    button.type = "button";
    button.className = "terminal-context-menu-item";
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    button.addEventListener("click", () => void activate());
    return button;
  }

  private readonly openAppearanceProfileSelector = (): void => {
    const openSelector = this.options.openAppearanceProfileSelector;
    if (openSelector === undefined || !this.canOpenAppearanceProfileSelector()) {
      this.appearanceButton.disabled = true;
      const nextItem = this.enabledItems()[0];
      if (nextItem === undefined) {
        this.close();
        this.options.focusTerminal();
      } else {
        nextItem.focus({ preventScroll: true });
      }
      return;
    }
    // Keep the native picker call in the menu item's click activation. Browsers
    // require that transient user activation for HTMLSelectElement.showPicker().
    this.close();
    openSelector();
  };

  private canOpenAppearanceProfileSelector(): boolean {
    if (this.options.openAppearanceProfileSelector === undefined) return false;
    try {
      return this.options.canOpenAppearanceProfileSelector?.() ?? true;
    } catch {
      return false;
    }
  }

  private readonly copy = (): Promise<void> =>
    this.copySelection("normalized", this.copyButton);

  private readonly copyWithoutFormatting = (): Promise<void> =>
    this.copySelection("unaltered", this.copyWithoutFormattingButton);

  private async copySelection(
    formatting: ClipboardTextFormatting,
    button: HTMLButtonElement,
  ): Promise<void> {
    const clipboard = this.options.clipboard;
    const selection = this.root.ownerDocument.getSelection();
    const text =
      formatting === "normalized"
        ? terminalSelectionText(this.root, selection)
        : unalteredTerminalSelectionText(this.root, selection);
    if (clipboard === undefined || text === undefined) return;
    try {
      await clipboard.writeText(text);
      this.close();
      this.options.focusTerminal();
    } catch {
      this.status.textContent = "Copy denied by the browser";
      button.focus({ preventScroll: true });
    }
  }

  private readonly paste = (): Promise<void> =>
    this.pasteClipboard("normalized", this.pasteButton);

  private readonly pasteWithoutFormatting = (): Promise<void> =>
    this.pasteClipboard("unaltered", this.pasteWithoutFormattingButton);

  private async pasteClipboard(
    formatting: ClipboardTextFormatting,
    button: HTMLButtonElement,
  ): Promise<void> {
    const clipboard = this.options.clipboard;
    if (clipboard === undefined) return;
    try {
      let text = "";
      const images: Blob[] = [];
      if (clipboard.read !== undefined) {
        for (const item of await clipboard.read()) {
          for (const type of item.types) {
            if (type === "text/plain" && text.length === 0) {
              text = await (await item.getType(type)).text();
            } else if (type.startsWith("image/")) {
              images.push(await item.getType(type));
            }
          }
        }
      } else {
        text = await clipboard.readText();
      }
      if (formatting === "normalized") text = normalizeClipboardText(text);
      if (text.length > 0 || images.length > 0) {
        await this.options.onPaste(text, images);
      }
      this.close();
      this.options.focusTerminal();
    } catch (error) {
      this.status.textContent =
        error instanceof Error ? error.message : "Paste denied by the browser";
      button.focus({ preventScroll: true });
    }
  }

  private readonly copyNewSessionAddress = async (): Promise<void> => {
    const clipboard = this.options.clipboard;
    const copyAddress = this.options.onCopyNewSessionAddress;
    if (clipboard === undefined || copyAddress === undefined) return;
    try {
      await copyAddress(clipboard);
      this.close();
      this.options.focusTerminal();
    } catch (error) {
      this.status.textContent =
        error instanceof Error
          ? error.message
          : "Unable to copy a new-session address";
      this.newSessionButton.focus({ preventScroll: true });
    }
  };

  private readonly openNewSession = async (): Promise<void> => {
    const openSession = this.options.onOpenNewSession;
    if (openSession === undefined) return;
    try {
      await openSession();
      this.close();
      this.options.focusTerminal();
    } catch (error) {
      this.status.textContent =
        error instanceof Error
          ? error.message
          : "Unable to open a new terminal session";
      this.openNewSessionButton.focus({ preventScroll: true });
    }
  };

  private enabledItems(): HTMLButtonElement[] {
    return [
      this.copyButton,
      this.copyWithoutFormattingButton,
      this.pasteButton,
      this.pasteWithoutFormattingButton,
      this.appearanceButton,
      this.openNewSessionButton,
      this.newSessionButton,
    ].filter((item) => !item.disabled);
  }

  private readonly onDocumentPointerDown = (event: PointerEvent): void => {
    if (!this.menu.hidden && !this.menu.contains(event.target as Node)) {
      this.close();
    }
  };

  private readonly onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (this.menu.hidden) return;
    // Shortcut-modified keys belong to the browser in browser mode and to the
    // terminal input router in passthrough mode. Leave them untouched here so
    // the mode owner later in the event path can make that decision.
    if (!isContextMenuNavigationKey(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
      this.options.focusTerminal();
      return;
    }
    event.preventDefault();
    const items = this.enabledItems();
    if (items.length === 0) return;
    const current = items.indexOf(
      this.root.ownerDocument.activeElement as HTMLButtonElement,
    );
    const delta = event.key === "ArrowDown" ? 1 : -1;
    items[(current + delta + items.length) % items.length]?.focus({
      preventScroll: true,
    });
  };
}
