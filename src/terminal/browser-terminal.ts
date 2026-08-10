import { WasmBridge, type TerminalCore } from "@wterm/core";
import { rowRegion } from "../animation/index.js";
import { measureTerminal, type TerminalGeometry } from "./geometry.js";
import { TerminalInput } from "./input.js";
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
import {
  clampScrollbackOffset,
  wheelDeltaInRows,
} from "./scrollback.js";
import { snapshotTerminal } from "./snapshot.js";
import { SynchronizedOutputGate } from "./synchronized-output-gate.js";
import type { VisualRowShift } from "./visual-rows.js";
import {
  TerminalSocket,
  type ConnectionState,
  type ServerControl,
} from "../transport/terminal-socket.js";

interface TerminalElements {
  root: HTMLElement;
  screen: HTMLElement;
  rows: HTMLElement;
  input: HTMLTextAreaElement;
  status: HTMLElement;
}

interface PendingTerminalRender {
  readonly descriptor: TerminalSnapshotDescriptor;
  readonly reset: boolean;
  readonly scrollbackOffset: number;
  readonly shift: VisualRowShift | null;
}

function createTerminalElements(container: HTMLElement): TerminalElements {
  container.innerHTML = `
    <section class="terminal-shell" aria-labelledby="terminal-title">
      <h1 class="sr-only" id="terminal-title">browser-tty</h1>
      <div class="terminal" data-testid="terminal" role="application" aria-label="Terminal">
        <div class="terminal-screen">
          <div class="terminal-rows" aria-label="Terminal output" aria-live="polite"></div>
          <textarea
            class="terminal-input"
            data-testid="terminal-input"
            aria-label="Terminal input"
            autocapitalize="off"
            autocomplete="off"
            autocorrect="off"
            spellcheck="false"
          ></textarea>
        </div>
        <div
          class="connection-status"
          data-testid="connection-status"
          data-state="connecting"
          role="status"
          aria-live="polite"
        >Initializing</div>
      </div>
    </section>
  `;

  const root = container.querySelector<HTMLElement>(".terminal");
  const screen = container.querySelector<HTMLElement>(".terminal-screen");
  const rows = container.querySelector<HTMLElement>(".terminal-rows");
  const input = container.querySelector<HTMLTextAreaElement>(".terminal-input");
  const status = container.querySelector<HTMLElement>(".connection-status");
  if (!root || !screen || !rows || !input || !status) {
    throw new Error("Unable to create terminal elements");
  }
  return { root, screen, rows, input, status };
}

export class BrowserTerminal {
  private readonly elements: TerminalElements;
  private readonly socket: TerminalSocket;
  private core: TerminalCore | undefined;
  private renderer: TerminalRenderer | undefined;
  private output: OrderedTerminalOutput | undefined;
  private renderGate:
    | SynchronizedOutputGate<PendingTerminalRender>
    | undefined;
  private pendingPresentation: PendingTerminalRender | undefined;
  private input: TerminalInput | undefined;
  private resizeObserver: ResizeObserver | undefined;
  private geometry: TerminalGeometry | undefined;
  private destroyed = false;
  private scrollbackOffset = 0;
  private wheelRemainder = 0;

  public constructor(container: HTMLElement) {
    this.elements = createTerminalElements(container);
    this.socket = new TerminalSocket({
      onData: (data) => this.write(data),
      onControl: (control) => this.handleControl(control),
      onState: (state, detail) => {
        if (state === "disconnected") this.finishOutput();
        this.setConnectionState(state, detail);
      },
    });
    this.elements.root.addEventListener("wheel", this.onWheel, {
      passive: false,
    });
  }

  public async start(): Promise<void> {
    try {
      await document.fonts.ready;
      const core = await WasmBridge.load();
      if (this.destroyed) return;

      const geometry = measureTerminal(this.elements.screen);
      core.init(geometry.cols, geometry.rows);
      this.core = core;
      this.geometry = geometry;
      this.renderer = new TerminalRenderer(this.elements.rows, (data) => {
        this.socket.sendInput(data);
      });
      this.output = new OrderedTerminalOutput(core);
      this.renderGate = new SynchronizedOutputGate({
        onRender: (presentation) => {
          this.pendingPresentation = undefined;
          const currentCore = this.core;
          if (currentCore === undefined) return;
          this.renderer?.scheduleLatest(
            presentation.descriptor,
            () => snapshotTerminal(currentCore, presentation.scrollbackOffset),
            presentation.shift,
            presentation.reset,
          );
        },
      });
      this.renderer.render(snapshotTerminal(core));
      core.clearDirty();

      this.input = new TerminalInput(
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
        },
      );
      this.observeSize();
      this.socket.resize(geometry.cols, geometry.rows);
      this.socket.connect();
      this.input.focus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setConnectionState("error", message);
    }
  }

  public destroy(): void {
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    this.input?.destroy();
    this.input = undefined;
    this.renderGate?.destroy();
    this.renderGate = undefined;
    this.pendingPresentation = undefined;
    this.output = undefined;
    this.renderer?.destroy();
    this.renderer = undefined;
    this.elements.root.removeEventListener("wheel", this.onWheel);
    this.socket.close();
  }

  private observeSize(): void {
    this.resizeObserver = new ResizeObserver(() => {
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
      core.resize(next.cols, next.rows);
      this.scrollbackOffset = clampScrollbackOffset(
        this.scrollbackOffset,
        core.getScrollbackCount(),
        core.usingAltScreen(),
      );
      this.wheelRemainder = 0;
      this.socket.resize(next.cols, next.rows);
      this.render(null, true);
    });
    this.resizeObserver.observe(this.elements.screen);
  }

  private write(data: Uint8Array): void {
    const core = this.core;
    const output = this.output;
    if (core === undefined || output === undefined) return;

    const wasUsingAltScreen = core.usingAltScreen();
    const batch = output.push(data, {
      afterCoreChunk: () => this.flushCoreResponse(),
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
    const scrollbackCount = core.getScrollbackCount();
    let presentation = summarizeScrollEvents(
      batch.scrollEvents,
      batch.overflowed,
    );
    if (batch.presentationInvalidated) {
      presentation = { forceReset: true, shift: null };
    }
    if (batch.screenTransitioned || wasUsingAltScreen !== usingAltScreen) {
      this.scrollbackOffset = 0;
      this.wheelRemainder = 0;
      presentation = { forceReset: true, shift: null };
    } else if (usingAltScreen) {
      this.scrollbackOffset = 0;
      this.wheelRemainder = 0;
    } else if (this.scrollbackOffset > 0) {
      // Keep the same historical content anchored as new rows arrive below it.
      this.scrollbackOffset = clampScrollbackOffset(
        this.scrollbackOffset + batch.historyRowsAppended,
        scrollbackCount,
        false,
      );
      presentation = { forceReset: presentation.forceReset, shift: null };
    }
    this.render(presentation.shift, presentation.forceReset);

    const title = core.getTitle();
    if (title !== null) document.title = `${title} — browser-tty`;
  }

  private flushCoreResponse(): void {
    const response = this.core?.getResponse();
    if (response !== null && response !== undefined) {
      this.socket.sendInput(response);
    }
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

  private render(
    shift: VisualRowShift | null = null,
    forceReset = false,
  ): void {
    const core = this.core;
    if (core === undefined) return;
    this.scrollbackOffset = clampScrollbackOffset(
      this.scrollbackOffset,
      core.getScrollbackCount(),
      core.usingAltScreen(),
    );
    this.elements.root.dataset.scrollbackOffset = String(this.scrollbackOffset);
    this.elements.root.dataset.scrollbackCount = String(
      core.getScrollbackCount(),
    );
    const next: PendingTerminalRender = {
      descriptor: {
        cols: core.getCols(),
        rows: core.getRows(),
        usingAltScreen: core.usingAltScreen(),
      },
      reset: forceReset,
      scrollbackOffset: this.scrollbackOffset,
      shift,
    };
    const presentation =
      this.pendingPresentation === undefined
        ? next
        : coalescePendingRenders(this.pendingPresentation, next);
    this.pendingPresentation = presentation;
    const gate = this.renderGate;
    if (gate === undefined) {
      this.pendingPresentation = undefined;
      this.renderer?.scheduleLatest(
        presentation.descriptor,
        () => snapshotTerminal(core, presentation.scrollbackOffset),
        presentation.shift,
        presentation.reset,
      );
    } else {
      gate.submit({
        generation: core.synchronizedOutputGeneration?.() ?? 0,
        snapshot: presentation,
        synchronized: core.synchronizedOutput?.() ?? false,
      });
    }
    core.clearDirty();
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
      core.usingAltScreen() ||
      core.getScrollbackCount() === 0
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
      core.getScrollbackCount(),
      false,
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
        this.setConnectionState("connected", control.shell);
        break;
      case "exit":
        this.finishOutput();
        this.setConnectionState(
          "exited",
          control.signal === undefined || control.signal === 0
            ? `Process exited (${control.exitCode})`
            : `Process ended by signal ${control.signal}`,
        );
        break;
      case "error":
        this.setConnectionState("error", control.message);
        break;
    }
  }

  private setConnectionState(state: ConnectionState, detail?: string): void {
    this.elements.status.dataset.state = state;
    const label: Record<ConnectionState, string> = {
      connecting: "Connecting",
      connected: "Connected",
      disconnected: "Disconnected",
      error: "Connection error",
      exited: "Exited",
    };
    this.elements.status.textContent = detail
      ? `${label[state]} · ${detail}`
      : label[state];
    this.elements.status.title = detail ?? label[state];
  }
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
