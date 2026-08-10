import { WasmBridge, type TerminalCore } from "@wterm/core";
import { measureTerminal, type TerminalGeometry } from "./geometry.js";
import { TerminalInput } from "./input.js";
import { TerminalRenderer } from "./renderer.js";
import { snapshotTerminal } from "./snapshot.js";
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
  private input: TerminalInput | undefined;
  private resizeObserver: ResizeObserver | undefined;
  private geometry: TerminalGeometry | undefined;
  private destroyed = false;

  public constructor(container: HTMLElement) {
    this.elements = createTerminalElements(container);
    this.socket = new TerminalSocket({
      onData: (data) => this.write(data),
      onControl: (control) => this.handleControl(control),
      onState: (state, detail) => this.setConnectionState(state, detail),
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
      this.renderer = new TerminalRenderer(this.elements.rows);
      this.renderer.render(snapshotTerminal(core));
      core.clearDirty();

      this.input = new TerminalInput(
        this.elements.root,
        this.elements.input,
        core,
        (data) => this.socket.sendInput(data),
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
    this.renderer?.destroy();
    this.renderer = undefined;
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
        return;
      }
      this.geometry = next;
      core.resize(next.cols, next.rows);
      this.socket.resize(next.cols, next.rows);
      this.render();
    });
    this.resizeObserver.observe(this.elements.screen);
  }

  private write(data: Uint8Array): void {
    const core = this.core;
    if (core === undefined) return;

    core.writeRaw(data, () => this.flushCoreResponse());
    this.flushCoreResponse();
    this.render();

    const title = core.getTitle();
    if (title !== null) document.title = `${title} — browser-tty`;
  }

  private flushCoreResponse(): void {
    const response = this.core?.getResponse();
    if (response !== null && response !== undefined) {
      this.socket.sendInput(response);
    }
  }

  private render(): void {
    const core = this.core;
    if (core === undefined) return;
    this.renderer?.schedule(snapshotTerminal(core));
    core.clearDirty();
  }

  private handleControl(control: ServerControl): void {
    switch (control.type) {
      case "ready":
        this.setConnectionState("connected", control.shell);
        break;
      case "exit":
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
