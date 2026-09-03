import { rowRegion } from "../animation/index.js";
import {
  AppearanceController,
  type AppliedAppearance,
} from "../appearance/appearance-controller.js";
import { measureTerminal, type TerminalGeometry } from "./geometry.js";
import { cloneScrollbackRow, HOT_SCROLLBACK_ROWS } from "./history-row.js";
import { isAltGraph, preparePaste, TerminalInput } from "./input.js";
import type { EncodedTerminalInput } from "./mouse-protocol.js";
import {
  OrderedTerminalOutput,
  type OrderedTerminalOutputBatch,
  type TerminalScrollEvent,
} from "./output-events.js";
import {
  TerminalRenderer,
  type TerminalSnapshotDescriptor,
} from "./renderer.js";
import { clampScrollbackOffset, wheelDeltaInRows } from "./scrollback.js";
import {
  PagedScrollback,
  type PagedScrollbackStats,
  type ScrollbackStorageFailure,
} from "./paged-scrollback.js";
import { snapshotTerminal, type TerminalSnapshot } from "./snapshot.js";
import { SynchronizedOutputGate } from "./synchronized-output-gate.js";
import { drainTerminalResponses } from "./terminal-responses.js";
import { readTerminalThemeColors } from "./theme-colors.js";
import type { VisualRowShift } from "./visual-rows.js";
import { WasmTerminalCore, type BrowserTerminalCore } from "./wasm-core.js";
import {
  TerminalSocket,
  type ConnectionState,
  type ServerControl,
} from "../transport/terminal-socket.js";
import {
  copyNewSessionAddress,
  openNewSessionTab,
  redeemNewSessionTicket,
} from "../transport/new-session-auth.js";
import { redeemRemoteLaunchTicket } from "../transport/remote-access.js";

interface TerminalElements {
  shell: HTMLElement;
  statusBar: HTMLElement;
  root: HTMLElement;
  backgroundSource: HTMLElement;
  backgroundShade: HTMLElement;
  sessionContext: HTMLElement;
  sessionShell: HTMLElement;
  sessionLocation: HTMLElement;
  sessionTitle: HTMLElement;
  profileControl: HTMLElement;
  profileSelect: HTMLSelectElement;
  profileStatus: HTMLElement;
  screen: HTMLElement;
  rows: HTMLElement;
  input: HTMLTextAreaElement;
  status: HTMLElement;
  pasteStatus: HTMLElement;
  keyboardHelp: HTMLElement;
  keyboardMode: HTMLElement;
  passthroughIndicator: HTMLElement;
  passthroughExit: HTMLButtonElement;
  passthroughAnnouncement: HTMLElement;
}

interface PendingTerminalRender {
  readonly descriptor: TerminalSnapshotDescriptor;
  readonly reset: boolean;
  readonly scrollbackOffset: number;
  readonly shift: VisualRowShift | null;
  readonly snapshot?: TerminalSnapshot;
}

interface PendingScrollbackPreparationRender {
  readonly forceReset: boolean;
  readonly shift: VisualRowShift | null;
}

export function isAppearanceProfileShortcut(event: KeyboardEvent): boolean {
  return (
    !event.repeat &&
    !event.defaultPrevented &&
    event.key.toLowerCase() === "a" &&
    event.ctrlKey &&
    event.altKey &&
    event.shiftKey &&
    !event.metaKey &&
    !isAltGraph(event)
  );
}

export interface BrowserScrollbackStats extends PagedScrollbackStats {
  readonly hotRows: number;
  readonly hotRowLimit: number;
  readonly peakResidentHistoryRows: number;
  readonly residentHistoryRows: number;
  readonly residentHistoryRowLimit: number;
  readonly totalRows: number;
}

interface ScrollbackDebugApi {
  awaitScrollbackIdle(): Promise<void>;
  failNextScrollbackStorage(operation: ScrollbackStorageFailure): void;
  scrollbackStats(): BrowserScrollbackStats;
  scrollbackStoreIds(): Promise<string[]>;
}

function createTerminalElements(container: HTMLElement): TerminalElements {
  container.innerHTML = `
    <section class="terminal-shell" aria-labelledby="terminal-title">
      <h1 class="sr-only" id="terminal-title">browser-tty</h1>
      <p class="sr-only" id="terminal-keyboard-help">
        Ctrl, Alt, and Super shortcuts stay with the browser. Ctrl+C copies selected terminal text, and Ctrl or Meta plus V pastes clipboard content. Copy and paste remove trailing whitespace and a shared indentation margin by default; the context menu provides unaltered actions. Press Ctrl+Alt+Shift+P to toggle terminal passthrough. Press Ctrl+Alt+Shift+A to open the appearance profile picker.
      </p>
      <header
        class="terminal-status-bar"
        data-testid="terminal-status-bar"
        role="region"
        aria-label="Terminal status and controls"
      >
        <div
          class="connection-status"
          data-testid="connection-status"
          data-state="connecting"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >Initializing</div>
        <div class="terminal-status-details">
          <div
            class="terminal-session-context"
            data-testid="session-context"
            role="group"
            aria-label="Terminal session context"
            hidden
          >
            <span class="terminal-session-shell" data-testid="session-shell"></span>
            <span class="terminal-status-separator" aria-hidden="true">·</span>
            <span class="terminal-session-location" data-testid="session-location"></span>
            <span class="terminal-session-title" data-testid="session-title" hidden></span>
          </div>
          <div
            class="paste-status"
            data-testid="paste-status"
            role="status"
            aria-live="polite"
            aria-atomic="true"
            hidden
          ></div>
        </div>
        <div
          class="terminal-status-controls"
          role="group"
          aria-label="Terminal controls"
        >
          <div
            class="appearance-profile-control"
            data-testid="appearance-profile-control"
            hidden
          >
            <label for="appearance-profile-select">Appearance</label>
            <select
              id="appearance-profile-select"
              data-testid="appearance-profile-select"
              aria-label="Appearance profile"
              aria-keyshortcuts="Control+Alt+Shift+A"
            ></select>
          </div>
          <div
            class="keyboard-mode-status"
            data-testid="keyboard-mode-status"
            data-mode="browser"
            role="group"
            aria-label="Keyboard mode: browser shortcuts"
          >
            <span class="keyboard-mode-browser">
              <span class="keyboard-mode-browser-long">Browser keys</span>
              <span class="keyboard-mode-browser-short" aria-hidden="true">Browser</span>
            </span>
            <div
              class="passthrough-indicator"
              data-testid="passthrough-indicator"
              hidden
            >
              <span class="passthrough-label-long">Terminal passthrough active</span>
              <span class="passthrough-label-short" aria-hidden="true">Passthrough</span>
              <span class="passthrough-label-compact" aria-hidden="true">PTY</span>
              <button
                class="passthrough-exit"
                data-testid="passthrough-exit"
                type="button"
                aria-label="Exit terminal passthrough mode"
                aria-keyshortcuts="Control+Alt+Shift+P"
              >Exit</button>
            </div>
          </div>
        </div>
        <div
          class="sr-only"
          data-testid="appearance-profile-status"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        ></div>
        <div
          class="sr-only"
          data-testid="passthrough-announcement"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        ></div>
      </header>
      <div
        class="terminal"
        data-testid="terminal"
        data-keyboard-mode="browser"
        role="application"
        aria-label="Terminal"
      >
        <div class="terminal-background" data-testid="terminal-background" aria-hidden="true">
          <div class="terminal-background-source"></div>
          <div class="terminal-background-shade"></div>
        </div>
        <div class="terminal-screen">
          <div class="terminal-rows" aria-label="Terminal output" aria-live="polite"></div>
          <textarea
            class="terminal-input"
            data-testid="terminal-input"
            aria-label="Terminal input"
            aria-describedby="terminal-keyboard-help"
            aria-keyshortcuts="Control+Alt+Shift+P Control+Alt+Shift+A"
            autocapitalize="off"
            autocomplete="off"
            autocorrect="off"
            spellcheck="false"
          ></textarea>
        </div>
      </div>
    </section>
  `;

  const shell = container.querySelector<HTMLElement>(".terminal-shell");
  const statusBar = container.querySelector<HTMLElement>(
    ".terminal-status-bar",
  );
  const root = container.querySelector<HTMLElement>(".terminal");
  const backgroundSource = container.querySelector<HTMLElement>(
    ".terminal-background-source",
  );
  const backgroundShade = container.querySelector<HTMLElement>(
    ".terminal-background-shade",
  );
  const sessionContext = container.querySelector<HTMLElement>(
    ".terminal-session-context",
  );
  const sessionShell = container.querySelector<HTMLElement>(
    ".terminal-session-shell",
  );
  const sessionLocation = container.querySelector<HTMLElement>(
    ".terminal-session-location",
  );
  const sessionTitle = container.querySelector<HTMLElement>(
    ".terminal-session-title",
  );
  const profileControl = container.querySelector<HTMLElement>(
    ".appearance-profile-control",
  );
  const profileSelect = container.querySelector<HTMLSelectElement>(
    ".appearance-profile-control select",
  );
  const profileStatus = container.querySelector<HTMLElement>(
    "[data-testid='appearance-profile-status']",
  );
  const screen = container.querySelector<HTMLElement>(".terminal-screen");
  const rows = container.querySelector<HTMLElement>(".terminal-rows");
  const input = container.querySelector<HTMLTextAreaElement>(".terminal-input");
  const status = container.querySelector<HTMLElement>(".connection-status");
  const pasteStatus = container.querySelector<HTMLElement>(".paste-status");
  const keyboardHelp = container.querySelector<HTMLElement>(
    "#terminal-keyboard-help",
  );
  const keyboardMode = container.querySelector<HTMLElement>(
    ".keyboard-mode-status",
  );
  const passthroughIndicator =
    container.querySelector<HTMLElement>(".passthrough-indicator");
  const passthroughExit =
    container.querySelector<HTMLButtonElement>(".passthrough-exit");
  const passthroughAnnouncement = container.querySelector<HTMLElement>(
    "[data-testid='passthrough-announcement']",
  );
  if (
    !shell ||
    !statusBar ||
    !root ||
    !backgroundSource ||
    !backgroundShade ||
    !sessionContext ||
    !sessionShell ||
    !sessionLocation ||
    !sessionTitle ||
    !profileControl ||
    !profileSelect ||
    !profileStatus ||
    !screen ||
    !rows ||
    !input ||
    !status ||
    !pasteStatus ||
    !keyboardHelp ||
    !keyboardMode ||
    !passthroughIndicator ||
    !passthroughExit ||
    !passthroughAnnouncement
  ) {
    throw new Error("Unable to create terminal elements");
  }
  return {
    shell,
    statusBar,
    root,
    backgroundSource,
    backgroundShade,
    sessionContext,
    sessionShell,
    sessionLocation,
    sessionTitle,
    profileControl,
    profileSelect,
    profileStatus,
    screen,
    rows,
    input,
    status,
    pasteStatus,
    keyboardHelp,
    keyboardMode,
    passthroughIndicator,
    passthroughExit,
    passthroughAnnouncement,
  };
}

export function shellQuotePath(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

export function composeClipboardPaste(
  text: string,
  paths: readonly string[],
): string {
  if (paths.length === 0) return text;
  const quotedPaths = paths.map(shellQuotePath).join(" ");
  if (text.length === 0) return quotedPaths;
  return `${text}${/\s$/u.test(text) ? "" : " "}${quotedPaths}`;
}

const MAX_STATUS_TEXT_LENGTH = 256;

function safeTitlePart(value: string): string {
  return value.replace(
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
    "�",
  );
}

function boundedStatusText(value: string): string {
  const safe = safeTitlePart(value);
  if (safe.length <= MAX_STATUS_TEXT_LENGTH) return safe;
  return `${safe.slice(0, MAX_STATUS_TEXT_LENGTH - 1)}…`;
}

export function terminalShellLabel(shell: string): string {
  const safe = safeTitlePart(shell).trim();
  if (safe.length === 0) return "Shell";
  const normalized = safe.length === 1 ? safe : safe.replace(/\/+$/u, "");
  const separator = normalized.lastIndexOf("/");
  const label = normalized.slice(separator + 1);
  return boundedStatusText(label.length === 0 ? normalized : label);
}

export function terminalDocumentTitle(cwd: string, home?: string): string {
  const normalized = cwd.length === 1 ? cwd : cwd.replace(/\/+$/u, "");
  const normalizedHome =
    home === undefined || home.length === 1 ? home : home.replace(/\/+$/u, "");
  if (normalized === normalizedHome) return "~";
  const separator = normalized.lastIndexOf("/");
  const directoryName = normalized.slice(separator + 1);
  return safeTitlePart(directoryName.length === 0 ? "/" : directoryName);
}

export class BrowserTerminal {
  private readonly elements: TerminalElements;
  private readonly appearance: AppearanceController;
  private readonly socket: TerminalSocket;
  private core: BrowserTerminalCore | undefined;
  private renderer: TerminalRenderer | undefined;
  private output: OrderedTerminalOutput | undefined;
  private renderGate: SynchronizedOutputGate<PendingTerminalRender> | undefined;
  private pendingPresentation: PendingTerminalRender | undefined;
  private input: TerminalInput | undefined;
  private resizeObserver: ResizeObserver | undefined;
  private geometry: TerminalGeometry | undefined;
  private scrollback: PagedScrollback | undefined;
  private alternateScrollback: PagedScrollback | undefined;
  private destroyed = false;
  private scrollbackOffset = 0;
  private scheduledScrollbackOffset = 0;
  private scrollbackChangeQueued = false;
  private scrollbackPreparationAbort: AbortController | undefined;
  private scrollbackPreparation: Promise<void> | undefined;
  private pendingScrollbackPreparation:
    PendingScrollbackPreparationRender | undefined;
  private wheelRemainder = 0;
  private pasteStatusTimer: ReturnType<typeof setTimeout> | undefined;
  private workingDirectory: string | undefined;
  private homeDirectory: string | undefined;
  private launchShell: string | undefined;
  private sessionPid: number | undefined;
  private applicationTitle: string | undefined;
  private displayedSessionId: string | undefined;
  private appearanceSessionId: string | undefined;

  public constructor(container: HTMLElement) {
    this.elements = createTerminalElements(container);
    this.appearance = new AppearanceController(
      {
        backgroundSource: this.elements.backgroundSource,
        backgroundShade: this.elements.backgroundShade,
        profileControl: this.elements.profileControl,
        profileSelect: this.elements.profileSelect,
        profileStatus: this.elements.profileStatus,
        root: this.elements.shell,
      },
      (appearance) => this.onAppearanceApplied(appearance),
      { onProfileControlHidden: () => this.input?.focus() },
    );
    this.socket = new TerminalSocket({
      onData: (data) => this.write(data),
      onControl: (control) => this.handleControl(control),
      onState: (state, detail) => {
        if (state === "disconnected") {
          this.finishOutput();
          void this.scrollback?.destroy();
          void this.alternateScrollback?.destroy();
        }
        if (state === "disconnected") this.finishInput();
        this.setConnectionState(state, detail);
      },
    });
    this.elements.root.addEventListener("wheel", this.onWheel, {
      passive: false,
    });
    this.elements.statusBar.addEventListener(
      "pointerdown",
      this.onStatusBarPointerDown,
    );
    this.elements.passthroughExit.addEventListener(
      "click",
      this.onPassthroughExit,
    );
    this.elements.passthroughExit.addEventListener(
      "mousedown",
      this.onPassthroughExitMouseDown,
    );
    this.elements.profileSelect.addEventListener(
      "keydown",
      this.onAppearanceSelectKeyDown,
    );
    document.addEventListener("keydown", this.onAppearanceShortcut, true);
    window.addEventListener("online", this.onWake);
    window.addEventListener("pageshow", this.onPageShow);
    window.addEventListener("pagehide", this.onNavigation);
    window.addEventListener("hashchange", this.onNavigation);
    window.addEventListener("popstate", this.onNavigation);
    document.addEventListener("visibilitychange", this.onVisibilityChange);
  }

  public async start(): Promise<void> {
    try {
      await redeemRemoteLaunchTicket(
        window.location,
        window.sessionStorage,
        window.history,
      );
      await redeemNewSessionTicket(
        window.location,
        window.sessionStorage,
        window.history,
      );
      await this.appearance.start();
      await document.fonts.ready;
      const core = await WasmTerminalCore.load("/wterm.wasm");
      if (this.destroyed) return;

      const geometry = measureTerminal(this.elements.screen);
      core.init(geometry.cols, geometry.rows);
      const theme = readTerminalThemeColors(this.elements.root);
      core.setDefaultColors(theme.foreground, theme.background);
      this.core = core;
      this.geometry = geometry;
      this.scrollback = new PagedScrollback({
        ...debugScrollbackOptions(),
        onChange: () => this.scheduleScrollbackChange(),
      });
      this.renderer = new TerminalRenderer(this.elements.rows, (data) => {
        this.socket.sendInput(data);
      });
      this.installScrollbackDebug();
      this.output = new OrderedTerminalOutput(core);
      this.renderGate = new SynchronizedOutputGate({
        onRender: (presentation) => {
          this.pendingPresentation = undefined;
          this.present(presentation);
        },
      });
      this.renderer.render(snapshotTerminal(core, 0, this.scrollback));
      core.clearDirty();

      const input = new TerminalInput(
        this.elements.root,
        this.elements.input,
        core,
        (data) => this.sendUserInput(data),
        {
          hitTestCell: (clientX, clientY) =>
            this.scrollbackOffset === 0
              ? this.renderer?.hitTestCell(clientX, clientY)
              : undefined,
          sendProtocol: (data) => this.socket.sendInput(data),
          ownedKeyboardRoots: [this.elements.statusBar],
          paste: (text, images) => this.pasteClipboard(text, images),
          onPasteError: (message) => this.showPasteStatus(message, true),
          onPassthroughModeChange: (active) =>
            this.setPassthroughMode(active),
          copyNewSessionAddress: (clipboard) =>
            this.newSessionSource().then((source) =>
              copyNewSessionAddress(
                window.location,
                window.sessionStorage,
                clipboard,
                source,
              ).then(() => undefined),
            ),
          openNewSession: () =>
            this.newSessionSource().then((source) =>
              openNewSessionTab(
                window.location,
                window.sessionStorage,
                source,
              ).then(() => undefined),
            ),
          canOpenAppearanceProfileSelector: () =>
            !this.elements.profileControl.hidden &&
            !this.elements.profileSelect.disabled &&
            Array.from(this.elements.profileSelect.options).filter(
              (option) => !option.disabled,
            ).length > 1,
          openAppearanceProfileSelector: this.openAppearanceProfileSelector,
        },
      );
      this.input = input;
      this.observeSize();
      this.socket.resize(geometry.cols, geometry.rows);
      this.socket.connect();
      if (this.input === input) input.focus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.finishInput();
      this.setConnectionState("error", message);
    }
  }

  private async newSessionSource(): Promise<{
    readonly sessionId: string;
    readonly sessionCapability: string;
  }> {
    const source = this.socket.sessionCredentials();
    if (source === undefined) {
      throw new Error("The current terminal session is not ready.");
    }
    return source;
  }

  public destroy(): void {
    this.destroyed = true;
    this.appearance.destroy();
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    this.finishInput();
    this.renderGate?.destroy();
    this.renderGate = undefined;
    this.pendingPresentation = undefined;
    this.output = undefined;
    this.scrollbackPreparationAbort?.abort();
    this.scrollbackPreparationAbort = undefined;
    this.pendingScrollbackPreparation = undefined;
    void this.scrollback?.destroy();
    void this.alternateScrollback?.destroy();
    this.renderer?.destroy();
    this.renderer = undefined;
    this.elements.root.removeEventListener("wheel", this.onWheel);
    this.elements.statusBar.removeEventListener(
      "pointerdown",
      this.onStatusBarPointerDown,
    );
    this.elements.passthroughExit.removeEventListener(
      "click",
      this.onPassthroughExit,
    );
    this.elements.passthroughExit.removeEventListener(
      "mousedown",
      this.onPassthroughExitMouseDown,
    );
    this.elements.profileSelect.removeEventListener(
      "keydown",
      this.onAppearanceSelectKeyDown,
    );
    document.removeEventListener("keydown", this.onAppearanceShortcut, true);
    window.removeEventListener("online", this.onWake);
    window.removeEventListener("pageshow", this.onPageShow);
    window.removeEventListener("pagehide", this.onNavigation);
    window.removeEventListener("hashchange", this.onNavigation);
    window.removeEventListener("popstate", this.onNavigation);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    if (this.pasteStatusTimer !== undefined) {
      clearTimeout(this.pasteStatusTimer);
      this.pasteStatusTimer = undefined;
    }
    this.elements.pasteStatus.hidden = true;
    this.elements.pasteStatus.textContent = "";
    delete this.elements.statusBar.dataset.messageActive;
    this.socket.close();
  }

  private readonly onWake = (): void => {
    this.socket.checkConnection();
  };

  private readonly onPageShow = (): void => {
    this.onNavigation();
    this.socket.checkConnection();
  };

  private readonly onNavigation = (): void => {
    this.input?.releasePressedKeys();
    this.input?.setPassthroughMode(false);
  };

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === "visible") this.socket.checkConnection();
  };

  private readonly onPassthroughExit = (): void => {
    this.input?.setPassthroughMode(false);
    this.input?.focus();
  };

  private readonly onPassthroughExitMouseDown = (event: MouseEvent): void => {
    // Keep DEC focus reporting stable while the pointer activates this local
    // control. The click still fires and returns focus to terminal input.
    event.preventDefault();
  };

  private readonly onStatusBarPointerDown = (event: PointerEvent): void => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest("button, select, label") !== null
    ) {
      return;
    }
    // Passive status chrome must not blur the terminal or generate DEC focus
    // transitions. Interactive native controls retain their usual behavior.
    event.preventDefault();
  };

  private readonly onAppearanceShortcut = (event: KeyboardEvent): void => {
    if (
      !isAppearanceProfileShortcut(event) ||
      this.input?.isPassthroughMode() === true ||
      this.elements.profileControl.hidden
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.openAppearanceProfileSelector();
  };

  private readonly openAppearanceProfileSelector = (): void => {
    const select = this.elements.profileSelect;
    select.focus({ preventScroll: true });
    const showPicker = (
      select as HTMLSelectElement & { showPicker?: () => void }
    ).showPicker;
    if (typeof showPicker !== "function") return;
    try {
      showPicker.call(select);
    } catch {
      // Focus is a usable keyboard fallback when the browser does not expose
      // or permit programmatic opening of its native picker.
    }
  };

  private readonly onAppearanceSelectKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.input?.focus();
  };

  private setPassthroughMode(active: boolean): void {
    const mode = active ? "passthrough" : "browser";
    if (this.elements.root.dataset.keyboardMode === mode) return;
    this.elements.root.dataset.keyboardMode = mode;
    this.elements.keyboardMode.dataset.mode = mode;
    this.elements.keyboardMode.setAttribute(
      "aria-label",
      active
        ? "Keyboard mode: terminal passthrough"
        : "Keyboard mode: browser shortcuts",
    );
    this.elements.passthroughIndicator.hidden = !active;
    this.elements.keyboardHelp.textContent = active
      ? "Terminal passthrough is active. Ctrl, Alt, and Super shortcuts are sent to the terminal. Press Ctrl+Alt+Shift+P or use the Exit button to return to browser shortcut mode."
      : "Ctrl, Alt, and Super shortcuts stay with the browser. Ctrl+C copies selected terminal text, and Ctrl or Meta plus V pastes clipboard content. Copy and paste remove trailing whitespace and a shared indentation margin by default; the context menu provides unaltered actions. Press Ctrl+Alt+Shift+P to toggle terminal passthrough. Press Ctrl+Alt+Shift+A to open the appearance profile picker.";
    this.elements.passthroughAnnouncement.textContent = active
      ? "Terminal passthrough mode active."
      : "Browser shortcut mode active.";
  }

  private observeSize(): void {
    this.resizeObserver = new ResizeObserver(() => this.remeasureGeometry());
    this.resizeObserver.observe(this.elements.screen);
  }

  private readonly onAppearanceApplied = (
    appearance: AppliedAppearance,
  ): void => {
    const core = this.core;
    if (core === undefined) return;
    const theme = readTerminalThemeColors(this.elements.root);
    core.setDefaultColors(theme.foreground, theme.background);
    if (appearance.fontChanged) this.remeasureGeometry();
  };

  private remeasureGeometry(): void {
    const core = this.core;
    if (core === undefined) return;

    const next = measureTerminal(this.elements.screen);
    if (
      this.geometry?.cols === next.cols &&
      this.geometry.rows === next.rows
    ) {
      this.renderer?.remeasure();
      return;
    }
    this.geometry = next;
    this.input?.releaseActivePointer();
    const previousRows = core.getRows();
    const previousHistoryCount = core.getScrollbackCount();
    const previousTotalHistoryCount = this.getScrollbackCount();
    const previousCursor = core.getCursor();
    const rowsAppendedByResize =
      !core.usingAltScreen() && next.rows < previousRows
        ? Math.max(0, previousCursor.row - next.rows + 1)
        : 0;
    const evictionCandidates = Array.from(
      {
        length: Math.min(rowsAppendedByResize, previousHistoryCount),
      },
      (_, index) =>
        cloneScrollbackRow(core, previousHistoryCount - 1 - index),
    );
    core.resize(next.cols, next.rows);
    const historyCounterDelta = Math.max(
      0,
      core.getScrollbackCount() - previousHistoryCount,
    );
    const evictedRows = Math.max(
      0,
      rowsAppendedByResize - historyCounterDelta,
    );
    if (evictedRows > 0) {
      this.scrollback?.append(evictionCandidates.slice(0, evictedRows));
    }
    if (this.scrollbackOffset > 0) {
      this.scrollbackOffset +=
        next.rows < previousRows
          ? rowsAppendedByResize
          : this.getScrollbackCount() - previousTotalHistoryCount;
    }
    this.scrollbackOffset = clampScrollbackOffset(
      this.scrollbackOffset,
      this.getScrollbackCount(),
    );
    this.wheelRemainder = 0;
    this.socket.resize(next.cols, next.rows);
    this.render(null, true);
  }

  private write(data: Uint8Array): void {
    const core = this.core;
    const output = this.output;
    if (core === undefined || output === undefined) return;

    const wasUsingAltScreen = core.usingAltScreen();
    const batch = output.push(data, {
      afterCoreChunk: () => this.flushCoreResponse(),
      onHistoryCleared: () => this.clearActiveHistory(),
      onHistoryEvicted: (rows) => this.scrollback?.append(rows),
      onAlternateHistoryAppended: (rows) =>
        this.alternateScrollback?.append(rows),
      onScreenChanged: (usingAltScreen) =>
        this.changeAlternateScreen(usingAltScreen),
    });
    this.flushCoreResponse();
    this.applyOutputBatch(batch, wasUsingAltScreen);
  }

  private finishOutput(): void {
    const core = this.core;
    const output = this.output;
    if (core === undefined || output === undefined) return;

    const wasUsingAltScreen = core.usingAltScreen();
    const batch = output.finish({
      afterCoreChunk: () => this.flushCoreResponse(),
      onHistoryCleared: () => this.clearActiveHistory(),
      onHistoryEvicted: (rows) => this.scrollback?.append(rows),
      onAlternateHistoryAppended: (rows) =>
        this.alternateScrollback?.append(rows),
      onScreenChanged: (usingAltScreen) =>
        this.changeAlternateScreen(usingAltScreen),
    });
    this.flushCoreResponse();
    this.applyOutputBatch(batch, wasUsingAltScreen);
    this.renderGate?.finish();
  }

  private applyOutputBatch(
    batch: OrderedTerminalOutputBatch,
    wasUsingAltScreen: boolean,
  ): void {
    const core = this.core;
    if (core === undefined || batch.unitsProcessed === 0) return;

    const usingAltScreen = core.usingAltScreen();
    const scrollbackCount = this.getScrollbackCount();
    let presentation = summarizeScrollEvents(
      batch.scrollEvents,
      batch.overflowed,
    );
    if (batch.presentationInvalidated) {
      presentation = { forceReset: true, shift: null };
    }
    if (batch.historyCleared) {
      this.scrollbackOffset = 0;
      this.wheelRemainder = 0;
      presentation = { forceReset: true, shift: null };
    } else if (
      batch.screenTransitioned ||
      wasUsingAltScreen !== usingAltScreen
    ) {
      this.scrollbackOffset = 0;
      this.wheelRemainder = 0;
      presentation = { forceReset: true, shift: null };
    } else if (this.scrollbackOffset > 0) {
      // Keep the same historical content anchored as new rows arrive below it.
      this.scrollbackOffset = clampScrollbackOffset(
        this.scrollbackOffset + batch.historyRowsAppended,
        scrollbackCount,
      );
      presentation = { forceReset: presentation.forceReset, shift: null };
    }
    this.render(presentation.shift, presentation.forceReset);

    const title = core.getTitle();
    if (title !== null) {
      const safeTitle = boundedStatusText(title);
      this.elements.root.dataset.terminalTitle = safeTitle;
      this.applicationTitle = safeTitle.length === 0 ? undefined : safeTitle;
      this.updateSessionContext();
    }
  }

  private updateDocumentTitle(): void {
    if (this.workingDirectory !== undefined) {
      document.title = terminalDocumentTitle(
        this.workingDirectory,
        this.homeDirectory,
      );
    }
  }

  private updateSessionContext(): void {
    const launchShell = this.launchShell;
    const sessionPid = this.sessionPid;
    if (launchShell === undefined || sessionPid === undefined) {
      this.elements.sessionContext.hidden = true;
      return;
    }

    const safeShell = boundedStatusText(launchShell);
    const shellLabel = terminalShellLabel(safeShell);
    const location =
      this.workingDirectory === undefined
        ? "Session ready"
        : boundedStatusText(
            terminalDocumentTitle(this.workingDirectory, this.homeDirectory),
          );
    const fullLocation =
      this.workingDirectory === undefined
        ? location
        : boundedStatusText(this.workingDirectory);
    const applicationTitle = this.applicationTitle;

    this.elements.sessionShell.textContent = `${shellLabel} · ${sessionPid}`;
    this.elements.sessionLocation.textContent = location;
    this.elements.sessionLocation.title = fullLocation;
    this.elements.sessionTitle.hidden = applicationTitle === undefined;
    this.elements.sessionTitle.textContent =
      applicationTitle === undefined ? "" : `· ${applicationTitle}`;
    this.elements.sessionTitle.title = applicationTitle ?? "";
    this.elements.sessionContext.hidden = false;
    this.elements.sessionContext.title = [
      `Shell: ${safeShell}`,
      `PID: ${sessionPid}`,
      `Directory: ${fullLocation}`,
      ...(applicationTitle === undefined
        ? []
        : [`Application title: ${applicationTitle}`]),
    ].join(" · ");
    this.elements.sessionContext.setAttribute(
      "aria-label",
      this.elements.sessionContext.title,
    );
  }

  private flushCoreResponse(): void {
    const core = this.core;
    if (core === undefined) return;
    drainTerminalResponses(core, (response) => this.socket.sendInput(response));
  }

  private sendUserInput(data: EncodedTerminalInput): void {
    if (data.length === 0) return;
    if (this.scrollbackOffset !== 0) {
      const previousOffset = this.scrollbackOffset;
      this.scrollbackOffset = 0;
      this.wheelRemainder = 0;
      const rows = this.core?.getRows() ?? 0;
      this.render(
        previousOffset < rows
          ? {
              deltaRows: previousOffset,
              region: rowRegion(0, rows),
            }
          : null,
        previousOffset >= rows,
      );
    } else {
      this.wheelRemainder = 0;
    }
    this.socket.sendInput(data);
  }

  private async pasteClipboard(
    text: string,
    images: readonly Blob[],
  ): Promise<void> {
    if (this.destroyed) return;
    const paths: string[] = [];
    if (images.length > 0)
      this.showPasteStatus("Saving clipboard image…", false);
    try {
      for (const image of images)
        paths.push(await this.socket.uploadImage(image));
      if (this.destroyed) return;
      const pasted = composeClipboardPaste(text, paths);
      if (pasted.length > 0) {
        this.sendUserInput(
          preparePaste(pasted, this.core?.bracketedPaste() ?? false),
        );
      }
      if (images.length > 0) {
        this.showPasteStatus(
          `${images.length} clipboard image${images.length === 1 ? "" : "s"} pasted`,
          false,
        );
      }
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Clipboard image paste failed.";
      if (!this.destroyed) this.showPasteStatus(message, true);
      throw error;
    }
  }

  private showPasteStatus(message: string, error: boolean): void {
    if (this.destroyed) return;
    if (this.pasteStatusTimer !== undefined)
      clearTimeout(this.pasteStatusTimer);
    this.elements.pasteStatus.hidden = false;
    this.elements.statusBar.dataset.messageActive = "true";
    this.elements.pasteStatus.dataset.state = error ? "error" : "active";
    this.elements.pasteStatus.textContent = error
      ? `Paste error: ${message}`
      : message;
    this.pasteStatusTimer = setTimeout(() => {
      this.elements.pasteStatus.hidden = true;
      delete this.elements.statusBar.dataset.messageActive;
      this.elements.pasteStatus.textContent = "";
      this.pasteStatusTimer = undefined;
    }, 4_000);
  }

  private render(
    shift: VisualRowShift | null = null,
    forceReset = false,
  ): void {
    const core = this.core;
    if (core === undefined) return;
    this.scrollbackOffset = clampScrollbackOffset(
      this.scrollbackOffset,
      this.getScrollbackCount(),
    );
    this.elements.root.dataset.scrollbackOffset = String(this.scrollbackOffset);
    this.elements.root.dataset.scrollbackCount = String(
      this.getScrollbackCount(),
    );
    const range = this.coldRangeForViewport(this.scrollbackOffset);
    const scrollback = this.activeColdScrollback();
    if (
      range !== undefined &&
      scrollback !== undefined &&
      !this.coldRangeIsResident(range.offset, range.count)
    ) {
      this.pendingScrollbackPreparation = {
        forceReset:
          forceReset ||
          (this.pendingScrollbackPreparation?.forceReset ?? false),
        shift: shift ?? this.pendingScrollbackPreparation?.shift ?? null,
      };
      if (this.scrollbackPreparation !== undefined) return;

      const controller = new AbortController();
      this.scrollbackPreparationAbort = controller;
      let complete = false;
      let preparation!: Promise<void>;
      preparation = scrollback
        .prepare(range.offset, range.count, controller.signal)
        .then((prepared) => {
          complete = prepared;
        })
        .catch(() => {})
        .finally(() => {
          if (this.scrollbackPreparation !== preparation) return;
          this.scrollbackPreparation = undefined;
          this.scrollbackPreparationAbort = undefined;
          const pending = this.pendingScrollbackPreparation;
          this.pendingScrollbackPreparation = undefined;
          if (this.destroyed) return;
          if (controller.signal.aborted) {
            if (pending !== undefined) {
              this.render(pending.shift, pending.forceReset);
            }
            return;
          }
          if (!complete) return;
          this.render(pending?.shift ?? null, pending?.forceReset ?? true);
        });
      this.scrollbackPreparation = preparation;
      return;
    }

    this.scrollbackPreparationAbort?.abort();
    this.scrollbackPreparationAbort = undefined;
    this.pendingScrollbackPreparation = undefined;
    this.queueRender(shift, forceReset);
  }

  private queueRender(
    requestedShift: VisualRowShift | null,
    requestedReset: boolean,
  ): void {
    const core = this.core;
    if (core === undefined) return;
    const offsetDelta = this.scheduledScrollbackOffset - this.scrollbackOffset;
    let shift = requestedShift;
    let forceReset = requestedReset;
    if (shift !== null && offsetDelta !== 0) {
      if (Math.abs(offsetDelta) < core.getRows()) {
        shift = {
          deltaRows: offsetDelta,
          region: rowRegion(0, core.getRows()),
        };
      } else {
        shift = null;
        forceReset = true;
      }
    }
    this.scheduledScrollbackOffset = this.scrollbackOffset;
    const next: PendingTerminalRender = {
      descriptor: {
        cols: core.getCols(),
        rows: core.getRows(),
        usingAltScreen: core.usingAltScreen(),
      },
      reset: forceReset,
      scrollbackOffset: this.scrollbackOffset,
      shift,
      ...(this.coldRangeForViewport(this.scrollbackOffset) === undefined
        ? {}
        : {
            snapshot: snapshotTerminal(
              core,
              this.scrollbackOffset,
              this.scrollback,
              this.alternateScrollback,
            ),
          }),
    };
    const presentation =
      this.pendingPresentation === undefined
        ? next
        : coalescePendingRenders(this.pendingPresentation, next);
    this.pendingPresentation = presentation;
    const gate = this.renderGate;
    if (gate === undefined) {
      this.pendingPresentation = undefined;
      this.present(presentation);
    } else {
      gate.submit({
        generation: core.synchronizedOutputGeneration?.() ?? 0,
        snapshot: presentation,
        synchronized: core.synchronizedOutput?.() ?? false,
      });
    }
    core.clearDirty();
  }

  private present(presentation: PendingTerminalRender): void {
    const core = this.core;
    const renderer = this.renderer;
    if (core === undefined || renderer === undefined) return;
    if (presentation.snapshot !== undefined) {
      renderer.schedule(
        presentation.snapshot,
        presentation.shift,
        presentation.reset,
      );
      return;
    }
    renderer.scheduleLatest(
      presentation.descriptor,
      () =>
        snapshotTerminal(
          core,
          presentation.scrollbackOffset,
          this.scrollback,
          this.alternateScrollback,
        ),
      presentation.shift,
      presentation.reset,
    );
  }

  private readonly onWheel = (event: WheelEvent): void => {
    if (this.input?.handleWheel(event) ?? false) {
      this.wheelRemainder = 0;
      return;
    }
    if (event.ctrlKey || event.metaKey) return;

    const core = this.core;
    const renderer = this.renderer;
    if (
      core === undefined ||
      renderer === undefined ||
      (core.usingAltScreen() && !event.shiftKey) ||
      this.getScrollbackCount() === 0
    ) {
      return;
    }

    const deltaRows = wheelDeltaInRows(
      event.deltaY,
      event.deltaMode,
      renderer.getRowHeight(),
      core.getRows(),
    );
    if (deltaRows === 0) return;

    event.preventDefault();
    this.wheelRemainder += deltaRows;
    const wholeRows =
      this.wheelRemainder < 0
        ? Math.ceil(this.wheelRemainder)
        : Math.floor(this.wheelRemainder);
    if (wholeRows === 0) return;

    this.wheelRemainder -= wholeRows;
    const nextOffset = clampScrollbackOffset(
      this.scrollbackOffset - wholeRows,
      this.getScrollbackCount(),
    );
    if (nextOffset === this.scrollbackOffset) {
      this.wheelRemainder = 0;
      return;
    }

    const previousOffset = this.scrollbackOffset;
    this.scrollbackOffset = nextOffset;
    const shiftRows = previousOffset - nextOffset;
    const terminalRows = core.getRows();
    this.render(
      Math.abs(shiftRows) < terminalRows
        ? {
            deltaRows: shiftRows,
            region: rowRegion(0, terminalRows),
          }
        : null,
      Math.abs(shiftRows) >= terminalRows,
    );
  };

  private handleControl(control: ServerControl): void {
    switch (control.type) {
      case "ready":
        {
          const sessionId = this.socket.sessionCredentials()?.sessionId;
          if (
            sessionId !== undefined &&
            this.displayedSessionId !== undefined &&
            sessionId !== this.displayedSessionId
          ) {
            this.workingDirectory = undefined;
            this.applicationTitle = undefined;
            delete this.elements.root.dataset.terminalTitle;
          }
          if (sessionId !== undefined) this.displayedSessionId = sessionId;
        }
        this.homeDirectory =
          typeof control.home === "string" ? control.home : undefined;
        this.launchShell =
          typeof control.shell === "string" ? control.shell : "Shell";
        this.sessionPid =
          Number.isSafeInteger(control.pid) && control.pid > 0
            ? control.pid
            : undefined;
        this.updateDocumentTitle();
        this.updateSessionContext();
        this.setConnectionState("connected");
        {
          const sessionId = this.socket.sessionCredentials()?.sessionId;
          if (sessionId !== undefined && sessionId !== this.appearanceSessionId) {
            this.appearanceSessionId = sessionId;
            void this.appearance.bindSession(sessionId);
          }
        }
        break;
      case "working-directory":
        this.workingDirectory = control.cwd;
        this.updateDocumentTitle();
        this.updateSessionContext();
        break;
      case "exit":
        if (this.appearanceSessionId !== undefined) {
          this.appearance.endSession(this.appearanceSessionId);
          this.appearanceSessionId = undefined;
        }
        this.finishOutput();
        this.finishInput();
        void this.scrollback?.destroy();
        void this.alternateScrollback?.destroy();
        this.setConnectionState(
          "exited",
          control.signal === undefined || control.signal === 0
            ? `Process exited (${control.exitCode})`
            : `Process ended by signal ${control.signal}`,
        );
        break;
      case "error":
        if (
          control.code === "session-unavailable" &&
          this.appearanceSessionId !== undefined
        ) {
          this.appearance.endSession(this.appearanceSessionId);
          this.appearanceSessionId = undefined;
        }
        this.setConnectionState("error", control.message);
        break;
    }
  }

  private finishInput(): void {
    this.input?.destroy();
    this.input = undefined;
    this.setPassthroughMode(false);
  }

  private setConnectionState(state: ConnectionState, detail?: string): void {
    this.elements.status.dataset.state = state;
    const label: Record<ConnectionState, string> = {
      connecting: "Connecting",
      reconnecting: "Reconnecting",
      connected: "Connected",
      disconnected: "Disconnected",
      error: "Connection error",
      exited: "Exited",
    };
    const safeDetail =
      detail === undefined ? undefined : boundedStatusText(detail);
    this.elements.status.textContent = safeDetail
      ? `${label[state]} · ${safeDetail}`
      : label[state];
    this.elements.status.title = safeDetail ?? label[state];
  }

  private changeAlternateScreen(usingAltScreen: boolean): void {
    this.scrollbackPreparationAbort?.abort();
    this.scrollbackPreparationAbort = undefined;
    this.scrollbackPreparation = undefined;
    this.pendingScrollbackPreparation = undefined;
    this.scrollbackOffset = 0;
    this.scheduledScrollbackOffset = 0;
    this.wheelRemainder = 0;

    const previous = this.alternateScrollback;
    this.alternateScrollback = undefined;
    if (previous !== undefined) void previous.destroy();
    if (usingAltScreen) {
      this.alternateScrollback = new PagedScrollback({
        ...debugScrollbackOptions(),
        onChange: () => this.scheduleScrollbackChange(),
      });
    }
  }

  private activeColdScrollback(): PagedScrollback | undefined {
    return this.core?.usingAltScreen()
      ? this.alternateScrollback
      : this.scrollback;
  }

  private clearActiveHistory(): void {
    if (this.core?.usingAltScreen() === false) this.core.clearScrollback();
    this.activeColdScrollback()?.clear();
  }

  private getScrollbackCount(): number {
    return this.core?.usingAltScreen()
      ? (this.alternateScrollback?.count ?? 0)
      : (this.core?.getScrollbackCount() ?? 0) +
          (this.scrollback?.count ?? 0);
  }

  private scheduleScrollbackChange(): void {
    if (this.scrollbackChangeQueued || this.destroyed) return;
    this.scrollbackChangeQueued = true;
    queueMicrotask(() => {
      this.scrollbackChangeQueued = false;
      if (this.destroyed || this.core === undefined) return;
      const count = this.getScrollbackCount();
      const previousCount = Number(
        this.elements.root.dataset.scrollbackCount ?? "0",
      );
      const clampedOffset = clampScrollbackOffset(
        this.scrollbackOffset,
        count,
      );
      if (count === previousCount && clampedOffset === this.scrollbackOffset) {
        return;
      }
      const offsetChanged = clampedOffset !== this.scrollbackOffset;
      this.scrollbackOffset = clampedOffset;
      this.render(null, offsetChanged);
    });
  }

  private coldRangeForViewport(
    scrollbackOffset: number,
  ): { count: number; offset: number } | undefined {
    const core = this.core;
    const cold = this.activeColdScrollback();
    if (core === undefined || cold === undefined || cold.count === 0) {
      return undefined;
    }
    const hotCount = core.usingAltScreen() ? 0 : core.getScrollbackCount();
    const newestGlobalOffset = Math.max(0, scrollbackOffset - core.getRows());
    const oldestGlobalOffset = scrollbackOffset - 1;
    if (oldestGlobalOffset < hotCount) return undefined;
    const newestColdOffset = Math.max(hotCount, newestGlobalOffset) - hotCount;
    const oldestColdOffset = Math.min(
      cold.count - 1,
      oldestGlobalOffset - hotCount,
    );
    if (oldestColdOffset < newestColdOffset) return undefined;
    return {
      count: oldestColdOffset - newestColdOffset + 1,
      offset: newestColdOffset,
    };
  }

  private coldRangeIsResident(offset: number, count: number): boolean {
    const cold = this.activeColdScrollback();
    if (cold === undefined) return true;
    for (let index = 0; index < count; index += 1) {
      if (cold.getRow(offset + index) === undefined) return false;
    }
    return true;
  }

  private installScrollbackDebug(): void {
    const debug = window.__browserTtyDebug as
      (typeof window.__browserTtyDebug & ScrollbackDebugApi) | undefined;
    if (debug === undefined) return;
    debug.awaitScrollbackIdle = async () => {
      await Promise.all([
        this.scrollback?.awaitIdle(),
        this.alternateScrollback?.awaitIdle(),
      ]);
    };
    debug.failNextScrollbackStorage = (operation) => {
      this.activeColdScrollback()?.failNext(operation);
    };
    debug.scrollbackStats = () => this.getScrollbackStats();
    debug.scrollbackStoreIds = async () =>
      (await this.scrollback?.listSessionIds()) ?? [];
  }

  private getScrollbackStats(): BrowserScrollbackStats {
    const cold = this.activeColdScrollback();
    const usingAltScreen = this.core?.usingAltScreen() ?? false;
    const hotRows = usingAltScreen ? 0 : (this.core?.getScrollbackCount() ?? 0);
    const stats = cold?.stats() ?? emptyPagedScrollbackStats();
    return {
      ...stats,
      hotRowLimit: usingAltScreen ? 0 : HOT_SCROLLBACK_ROWS,
      hotRows,
      peakResidentHistoryRows:
        (usingAltScreen ? 0 : HOT_SCROLLBACK_ROWS) + stats.peakResidentRows,
      residentHistoryRowLimit:
        (usingAltScreen ? 0 : HOT_SCROLLBACK_ROWS) + stats.residentRowLimit,
      residentHistoryRows: hotRows + stats.residentRows,
      totalRows: hotRows + stats.totalRows,
    };
  }
}

function emptyPagedScrollbackStats(): PagedScrollbackStats {
  return {
    degraded: false,
    deleteFailures: 0,
    diskBytes: 0,
    diskReads: 0,
    diskWrites: 0,
    droppedRows: 0,
    durableRows: 0,
    generation: 0,
    pageRows: 0,
    peakResidentRows: 0,
    pendingReads: 0,
    pendingMaintenance: 0,
    pendingWrites: 0,
    persistedPageLimit: 0,
    persistedPages: 0,
    readFailures: 0,
    residentRowLimit: 0,
    residentRows: 0,
    sessionId: "closed",
    totalRows: 0,
    writeFailures: 0,
  };
}

function debugScrollbackOptions(): { maxDiskBytes?: number } {
  const parameters = new URLSearchParams(window.location.search);
  if (parameters.get("debug") !== "1") return {};
  const value = Number(parameters.get("scrollbackDiskBytes"));
  return Number.isSafeInteger(value) && value > 0
    ? { maxDiskBytes: value }
    : {};
}

function coalescePendingRenders(
  previous: PendingTerminalRender,
  next: PendingTerminalRender,
): PendingTerminalRender {
  if (
    previous.reset ||
    next.reset ||
    previous.descriptor.cols !== next.descriptor.cols ||
    previous.descriptor.rows !== next.descriptor.rows ||
    previous.descriptor.usingAltScreen !== next.descriptor.usingAltScreen
  ) {
    return { ...next, reset: true, shift: null };
  }
  if (next.shift === null) return { ...next, shift: previous.shift };
  if (previous.shift === null) return next;
  if (
    previous.shift.region.start !== next.shift.region.start ||
    previous.shift.region.end !== next.shift.region.end
  ) {
    return { ...next, reset: true, shift: null };
  }

  const deltaRows = previous.shift.deltaRows + next.shift.deltaRows;
  const regionSize = next.shift.region.end - next.shift.region.start;
  if (deltaRows === 0) return { ...next, shift: null };
  if (Math.abs(deltaRows) >= regionSize) {
    return { ...next, reset: true, shift: null };
  }
  return {
    ...next,
    shift: { deltaRows, region: next.shift.region },
  };
}

interface ScrollPresentation {
  readonly forceReset: boolean;
  readonly shift: VisualRowShift | null;
}

function summarizeScrollEvents(
  events: readonly TerminalScrollEvent[],
  overflowed: boolean,
): ScrollPresentation {
  if (overflowed) return { forceReset: true, shift: null };

  let shift: VisualRowShift | null = null;
  for (const event of events) {
    const regionSize = event.region.end - event.region.start;
    if (Math.abs(event.deltaRows) >= regionSize) {
      return { forceReset: true, shift: null };
    }
    if (shift === null) {
      shift = { deltaRows: event.deltaRows, region: event.region };
      continue;
    }
    if (
      shift.region.start !== event.region.start ||
      shift.region.end !== event.region.end
    ) {
      return { forceReset: true, shift: null };
    }
    const deltaRows: number = shift.deltaRows + event.deltaRows;
    if (deltaRows === 0) {
      shift = null;
      continue;
    }
    if (Math.abs(deltaRows) >= regionSize) {
      return { forceReset: true, shift: null };
    }
    shift = { deltaRows, region: event.region };
  }

  return { forceReset: false, shift };
}
