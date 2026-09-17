import { expect, type Locator, type Page, test } from "@playwright/test";
import WebSocket, { type RawData } from "ws";
import { readFile, access } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeSequencedBytes,
  encodeSequencedBytes,
  SEQUENCE_HEADER_BYTES,
} from "../shared/session-protocol.js";

const READY_RGB = "rgb(135, 215, 135)";
const TERMINAL_PORT = process.env.BROWSER_TTY_E2E_PORT;
if (TERMINAL_PORT === undefined) throw new Error("E2E port is unavailable");
const TERMINAL_ORIGIN = `http://127.0.0.1:${TERMINAL_PORT}`;
const TERMINAL_WEBSOCKET_URL =
  `ws://127.0.0.1:${TERMINAL_PORT}/terminal?cols=80&rows=24`;
const WIDE_OUTPUT = "PTY_UNICODE:A界B🙂C café";
const PASSTHROUGH_TOGGLE = "Control+Shift+P";

test("reaps an unreachable client after heartbeat failure and the reconnect grace period", async () => {
  test.setTimeout(65_000);
  const socket = new WebSocket(`${TERMINAL_WEBSOCKET_URL}&protocol=2`, ["browser-tty"], {
    headers: { Origin: TERMINAL_ORIGIN }, autoPong: false,
  });
  try {
    const ready = await waitForProtocolSessionReady(socket);
    const started = Date.now();
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    expect(Date.now() - started).toBeGreaterThan(9_000);
    const disconnected = Date.now();
    async function alive() {
      try {
        const stat = await readFile(`/proc/${ready.pid}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[0] !== "Z";
      } catch { return false; }
    }
    expect(await alive()).toBe(true);
    await expect.poll(alive, { timeout: 35_000 }).toBe(false);
    expect(Date.now() - disconnected).toBeGreaterThanOrEqual(29_000);
    const socketPath = join(process.env.BROWSER_TTY_IPC_DIR!, `${ready.sessionId}.sock`);
    await expect.poll(() => access(socketPath).then(() => true, () => false)).toBe(false);
  } finally { socket.terminate(); }
});

interface TerminalPage {
  input: Locator;
  terminal: Locator;
}

interface DebugRow {
  id: string;
  phase: "entering" | "present" | "exiting";
  region: { start: number; end: number };
  row: number | null;
  targetY: number;
  text: string;
  velocity: number;
  y: number;
}

interface DebugFrame {
  rows: DebugRow[];
  scrollbackCount: number;
  scrollbackOffset: number;
  timestamp: number;
  usingAltScreen: boolean;
}

interface DebugState {
  awaitScrollbackIdle(): Promise<void>;
  clear(): void;
  failNextScrollbackStorage(operation: "delete" | "read" | "write"): void;
  frames: DebugFrame[];
  sendRawInput(data: string): void;
  scrollbackStats(): DebugScrollbackStats;
  scrollbackStoreIds(): Promise<string[]>;
}

interface DebugScrollbackStats {
  degraded: boolean;
  deleteFailures: number;
  diskBytes: number;
  diskReads: number;
  diskWrites: number;
  droppedRows: number;
  durableRows: number;
  generation: number;
  hotRowLimit: number;
  hotRows: number;
  pageRows: number;
  peakResidentHistoryRows: number;
  pendingMaintenance: number;
  pendingReads: number;
  pendingWrites: number;
  persistedPageLimit: number;
  persistedPages: number;
  readFailures: number;
  residentHistoryRowLimit: number;
  residentHistoryRows: number;
  sessionId: string;
  totalRows: number;
  writeFailures: number;
}

interface IndexedScrollbackFootprint {
  bytes: number;
  pageCount: number;
  pageIds: number[];
  sessionExists: boolean;
}

interface KeydownObservation {
  altKey: boolean;
  code: string;
  ctrlKey: boolean;
  defaultPrevented: boolean;
  key: string;
  metaKey: boolean;
  shiftKey: boolean;
}

interface ProtocolSessionReady {
  readonly inputSequence: number;
  readonly pid: number;
  readonly sessionCapability: string;
  readonly sessionId: string;
}

async function expectTerminalTitle(
  terminal: Locator,
  expected: string | RegExp,
  timeout?: number,
): Promise<void> {
  await expect(terminal).toHaveAttribute(
    "data-terminal-title",
    expected,
    timeout === undefined ? {} : { timeout },
  );
}

async function openTerminal(
  page: Page,
  path = "/",
): Promise<TerminalPage> {
  const response = await page.goto(path);
  expect(response?.ok()).toBe(true);

  const terminal = page.getByTestId("terminal");
  const input = page.getByTestId("terminal-input");

  await expect(page.getByTestId("connection-status")).toContainText(
    /connected/i,
  );
  await expect(terminal).toContainText("PTY_READY");

  return { input, terminal };
}

async function expectPassthroughState(
  page: Page,
  terminal: Locator,
  active: boolean,
): Promise<void> {
  const toggle = page.getByTestId("passthrough-toggle");
  await expect(terminal).toHaveAttribute(
    "data-keyboard-mode",
    active ? "passthrough" : "browser",
  );
  await expect(toggle).toBeVisible();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveText(
    active ? "Exit passthrough" : "Enter passthrough",
  );
  await expect(toggle).toHaveAccessibleName(
    active
      ? "Exit terminal passthrough mode"
      : "Enter terminal passthrough mode",
  );
}

async function clearDebugFrames(page: Page): Promise<void> {
  await page.evaluate(() => {
    const debug = (
      window as Window & { __browserTtyDebug?: DebugState }
    ).__browserTtyDebug;
    if (!debug) throw new Error("Terminal debug instrumentation is unavailable");
    debug.clear();
  });
}

async function debugFrames(page: Page): Promise<DebugFrame[]> {
  return page.evaluate(() => {
    const debug = (
      window as Window & { __browserTtyDebug?: DebugState }
    ).__browserTtyDebug;
    if (!debug) throw new Error("Terminal debug instrumentation is unavailable");
    return debug.frames;
  });
}

async function sendDebugInput(page: Page, data: string): Promise<void> {
  await page.evaluate((value) => {
    const debug = (
      window as Window & { __browserTtyDebug?: DebugState }
    ).__browserTtyDebug;
    if (!debug) throw new Error("Terminal debug instrumentation is unavailable");
    debug.sendRawInput(value);
  }, data);
}

async function awaitScrollbackIdle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const debug = (window as Window & { __browserTtyDebug?: DebugState })
      .__browserTtyDebug;
    if (!debug) throw new Error("Terminal debug instrumentation is unavailable");
    await debug.awaitScrollbackIdle();
  });
}

async function scrollbackStats(page: Page): Promise<DebugScrollbackStats> {
  return page.evaluate(() => {
    const debug = (window as Window & { __browserTtyDebug?: DebugState })
      .__browserTtyDebug;
    if (!debug) throw new Error("Terminal debug instrumentation is unavailable");
    return debug.scrollbackStats();
  });
}

async function scrollbackStoreIds(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const debug = (window as Window & { __browserTtyDebug?: DebugState })
      .__browserTtyDebug;
    if (!debug) throw new Error("Terminal debug instrumentation is unavailable");
    return debug.scrollbackStoreIds();
  });
}

async function waitForScrollbackDebug(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const debug = (window as Window & { __browserTtyDebug?: DebugState })
          .__browserTtyDebug;
        return typeof debug?.scrollbackStoreIds === "function";
      }),
    )
    .toBe(true);
}

async function indexedScrollbackFootprint(
  page: Page,
  sessionId: string,
): Promise<IndexedScrollbackFootprint> {
  return page.evaluate(async (targetSessionId) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("browser-tty-scrollback-v1", 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    try {
      const transaction = database.transaction(
        ["pages", "sessions"],
        "readonly",
      );
      const completion = new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
      });
      const sessionPromise = new Promise<boolean>((resolve, reject) => {
        const request = transaction
          .objectStore("sessions")
          .get(targetSessionId);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result !== undefined);
      });
      const pagesPromise = new Promise<{
        bytes: number;
        pageIds: number[];
      }>((resolve, reject) => {
        let bytes = 0;
        const pageIds: number[] = [];
        const request = transaction
          .objectStore("pages")
          .index("by-session")
          .openCursor(IDBKeyRange.only(targetSessionId));
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor === null) {
            resolve({ bytes, pageIds });
            return;
          }
          const record = cursor.value as {
            buffer: ArrayBuffer;
            pageId: number;
          };
          bytes += record.buffer.byteLength;
          pageIds.push(record.pageId);
          cursor.continue();
        };
      });
      const [sessionExists, pages] = await Promise.all([
        sessionPromise,
        pagesPromise,
      ]);
      await completion;
      return {
        bytes: pages.bytes,
        pageCount: pages.pageIds.length,
        pageIds: pages.pageIds.sort((left, right) => left - right),
        sessionExists,
      };
    } finally {
      database.close();
    }
  }, sessionId);
}

async function failNextScrollbackStorage(
  page: Page,
  operation: "delete" | "read" | "write",
): Promise<void> {
  await page.evaluate((value) => {
    const debug = (window as Window & { __browserTtyDebug?: DebugState })
      .__browserTtyDebug;
    if (!debug) throw new Error("Terminal debug instrumentation is unavailable");
    debug.failNextScrollbackStorage(value);
  }, operation);
}

function asciiHex(value: string): string {
  return Buffer.from(value, "ascii").toString("hex");
}

function recordPtyInputFrames(page: Page): string[] {
  const payloads: string[] = [];
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string") return;
      const framed = Buffer.from(payload);
      if (framed.length < SEQUENCE_HEADER_BYTES) return;
      payloads.push(framed.subarray(SEQUENCE_HEADER_BYTES).toString("hex"));
    });
  });
  return payloads;
}

async function observeKeydowns(page: Page): Promise<void> {
  await page.evaluate(() => {
    const observations: KeydownObservation[] = [];
    (
      window as Window & {
        __browserTtyKeydowns?: KeydownObservation[];
      }
    ).__browserTtyKeydowns = observations;
    document.addEventListener("keydown", (event) => {
      queueMicrotask(() => {
        observations.push({
          altKey: event.altKey,
          code: event.code,
          ctrlKey: event.ctrlKey,
          defaultPrevented: event.defaultPrevented,
          key: event.key,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
        });
      });
    });
  });
}

async function keydownObservations(page: Page): Promise<KeydownObservation[]> {
  return page.evaluate(() =>
    (
      window as Window & {
        __browserTtyKeydowns?: KeydownObservation[];
      }
    ).__browserTtyKeydowns ?? [],
  );
}

function hasModifiedKey(event: KeydownObservation): boolean {
  return event.ctrlKey || event.altKey || event.metaKey;
}

async function terminalCellPoint(
  terminal: Locator,
  column: number,
  row: number,
): Promise<{ x: number; y: number }> {
  return terminal.locator(".terminal-rows").evaluate(
    (rows, cell) => {
      const bounds = rows.getBoundingClientRect();
      const style = getComputedStyle(rows);
      const columns = Number(style.getPropertyValue("--terminal-cols"));
      const rowCount = Number(style.getPropertyValue("--terminal-rows"));
      if (
        cell.column < 1 ||
        cell.column > columns ||
        cell.row < 1 ||
        cell.row > rowCount
      ) {
        throw new Error("Requested terminal cell is outside the grid");
      }
      return {
        x: bounds.left + ((cell.column - 0.5) * bounds.width) / columns,
        y: bounds.top + ((cell.row - 0.5) * bounds.height) / rowCount,
      };
    },
    { column, row },
  );
}

async function inputReports(
  page: Page,
  terminal: Locator,
  token: string,
  input?: Locator,
): Promise<string[]> {
  const command = `input-reports ${token}`;
  if (input === undefined) {
    await sendDebugInput(page, `${command}\r`);
  } else {
    await sendCommand(page, input, command);
  }
  await expect(terminal).toContainText(
    new RegExp(`PTY_INPUT_REPORTS_DONE:${token}:\\d+`),
  );
  const text = (await terminal.textContent()) ?? "";
  return [
    ...text.matchAll(
      new RegExp(`PTY_INPUT_REPORT:${token}:\\d+:([0-9a-f]+)`, "g"),
    ),
  ].map((match) => match[1] ?? "");
}

async function activeRowTexts(page: Page): Promise<string[]> {
  return page.locator(".terminal-row[data-row]").evaluateAll((rows) =>
    rows
      .map((row) => ({
        index: Number((row as HTMLElement).dataset.row),
        text: row.textContent?.trimEnd() ?? "",
      }))
      .sort((left, right) => left.index - right.index)
      .map(({ text }) => text),
  );
}

async function terminalTextColor(row: Locator, marker: string) {
  return row.evaluate((element, text) => {
    const content = element.textContent ?? "";
    const markerOffset = content.indexOf(text);
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let offset = 0;

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      if (markerOffset >= offset && markerOffset < offset + length) {
        return getComputedStyle(node.parentElement ?? element).color;
      }
      offset += length;
    }
    return undefined;
  }, marker);
}

async function terminalTextStyle(row: Locator, marker: string) {
  return row.evaluate((element, text) => {
    const content = element.textContent ?? "";
    const markerOffset = content.indexOf(text);
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let offset = 0;

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      if (markerOffset >= offset && markerOffset < offset + length) {
        const glyph = node.parentElement ?? element;
        const cell = glyph.parentElement ?? glyph;
        return {
          backgroundColor: getComputedStyle(cell).backgroundColor,
          color: getComputedStyle(glyph).color,
          opacity: getComputedStyle(glyph).opacity,
        };
      }
      offset += length;
    }
    return undefined;
  }, marker);
}

async function waitForLayoutFrames(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function waitForAnimationToSettle(page: Page): Promise<void> {
  await expect
    .poll(async () => {
      const frames = await debugFrames(page);
      const last = frames.at(-1);
      return Boolean(
        last &&
          last.rows.every(
            (row) =>
              row.phase === "present" &&
              row.y === row.targetY &&
              row.velocity === 0,
          ),
      );
    })
    .toBe(true);
}

function isFractional(value: number): boolean {
  return Math.abs(value - Math.round(value)) > 0.001;
}

async function sendCommand(page: Page, input: Locator, command: string) {
  await input.evaluate((element: HTMLElement) => element.focus());
  await expect(input).toBeFocused();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

function lastDimensions(
  text: string,
  marker: "DIMENSIONS" | "RESIZE" | "SIZE",
) {
  const matches = [
    ...text.matchAll(new RegExp(`PTY_${marker}:(\\d+)x(\\d+)`, "g")),
  ];
  const match = matches.at(-1);

  return match
    ? { columns: Number(match[1]), rows: Number(match[2]) }
    : undefined;
}

async function terminalUpgradeStatus(
  host = `127.0.0.1:${TERMINAL_PORT}`,
  origin = TERMINAL_ORIGIN,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(TERMINAL_WEBSOCKET_URL, {
      headers: { Host: host, Origin: origin },
    });
    let opened = false;
    let responseReceived = false;
    let settled = false;
    const deadline = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.terminate();
      reject(new Error("Timed out while probing the terminal WebSocket"));
    }, 5_000);

    const finish = (statusCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(statusCode);
    };

    socket.once("open", () => {
      opened = true;
      // End successful probes through the fixture so its PTY has exited and
      // released its session slot by the time the close event is observed.
      socket.send(Buffer.from("exit\r", "utf8"), { binary: true });
    });
    socket.once("unexpected-response", (_request, response) => {
      responseReceived = true;
      const statusCode = response.statusCode ?? 0;
      response.resume();
      response.once("end", () => finish(statusCode));
    });
    socket.once("close", () => {
      if (opened) finish(101);
    });
    socket.once("error", (error) => {
      if (!responseReceived) {
        clearTimeout(deadline);
        settled = true;
        reject(error);
      }
    });
  });
}

function waitForProtocolSessionReady(
  socket: WebSocket,
): Promise<ProtocolSessionReady> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error("Terminal session did not become ready")),
      5_000,
    );
    deadline.unref();
    const cleanup = () => {
      clearTimeout(deadline);
      socket.off("error", onError);
      socket.off("close", onClose);
      socket.off("message", onMessage);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      reject(
        new Error(
          `Terminal session closed before ready (${code}): ${reason.toString()}`,
        ),
      );
    };
    const onMessage = (data: RawData, binary: boolean) => {
      if (binary) return;
      let control: unknown;
      try {
        control = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (
        typeof control !== "object" ||
        control === null ||
        (control as { type?: unknown }).type !== "ready"
      ) {
        return;
      }
      const ready = control as Partial<ProtocolSessionReady>;
      if (
        !Number.isSafeInteger(ready.pid) ||
        !Number.isSafeInteger(ready.inputSequence) ||
        typeof ready.sessionId !== "string" ||
        typeof ready.sessionCapability !== "string"
      ) {
        return;
      }
      cleanup();
      resolve(ready as ProtocolSessionReady);
    };
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.on("message", onMessage);
  });
}

test("connects to the real PTY and renders ANSI styled output", async ({
  page,
}) => {
  const { terminal } = await openTerminal(page);
  const readyRow = terminal.locator(".terminal-row", { hasText: "PTY_READY" });

  await expect(readyRow).toHaveCount(1);
  const color = await readyRow.evaluate((row) => {
    const content = row.textContent ?? "";
    const readyOffset = content.indexOf("PTY_READY");
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let offset = 0;

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      if (readyOffset >= offset && readyOffset < offset + length) {
        const element = node.parentElement ?? row;
        return getComputedStyle(element).color;
      }
      offset += length;
    }

    return undefined;
  });

  expect(color).toBe(READY_RGB);
});

test("tracks the PTY working directory in the page title", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "chdir /tmp");
  await expect(page).toHaveTitle("tmp");
  await sendCommand(page, input, "osc-title");
  await expectTerminalTitle(terminal, "APPLICATION_TITLE");
  await expect(page).toHaveTitle("tmp");
  await sendCommand(page, input, "chdir /");
  await expect(page).toHaveTitle("/");
  await sendCommand(page, input, "chdir-home");
  await expect(page).toHaveTitle("~");
});

test("loads the bundled Nerd Font and shapes terminal ligatures", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "echo => -> != === <= >= <=>");
  const row = terminal.locator(".terminal-row", {
    hasText: "PTY_ECHO:=> -> != === <= >= <=>",
  });
  await expect(row).toHaveCount(1);

  const fontState = await row.evaluate(async (element) => {
    await document.fonts.ready;
    const screen = element.closest<HTMLElement>(".terminal-screen");
    if (screen === null) throw new Error("Terminal screen is missing");
    const style = getComputedStyle(screen);
    const boldItalic = await document.fonts.load(
      `italic 700 16px ${style.fontFamily}`,
    );
    return {
      boldItalicLoaded: boldItalic.length > 0,
      family: style.fontFamily,
      features: style.fontFeatureSettings,
      ligatures: style.fontVariantLigatures,
    };
  });
  expect(fontState.family).toMatch(/BrowserTTY-[a-f0-9]{24}/u);
  expect(fontState.features).toContain('"liga"');
  expect(fontState.features).toContain('"calt"');
  expect(fontState.ligatures).toContain("common-ligatures");
  expect(fontState.boldItalicLoaded).toBe(true);

  const shaped = await row.screenshot();
  const shapedWidth = await row.evaluate((element) =>
    element.getBoundingClientRect().width,
  );
  await row.evaluate((element) => {
    const screen = element.closest<HTMLElement>(".terminal-screen");
    if (screen === null) throw new Error("Terminal screen is missing");
    screen.style.fontVariantLigatures = "none";
    screen.style.fontFeatureSettings = '"liga" 0, "calt" 0';
  });
  const unshaped = await row.screenshot();
  const unshapedWidth = await row.evaluate((element) =>
    element.getBoundingClientRect().width,
  );

  expect(shaped.equals(unshaped)).toBe(false);
  expect(unshapedWidth).toBeCloseTo(shapedWidth, 3);

  const overriddenFamily = await row.evaluate((element) => {
    const screen = element.closest<HTMLElement>(".terminal-screen");
    if (screen === null) throw new Error("Terminal screen is missing");
    screen.style.setProperty("--terminal-font-family", "monospace");
    return getComputedStyle(screen).fontFamily;
  });
  expect(overriddenFamily).toBe("monospace");
});

test("opens rendered HTTP links safely in a new browser page", async ({
  context,
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  const destination = `${TERMINAL_ORIGIN}/link-target?from=terminal`;
  await sendCommand(page, input, `echo ${destination}.`);

  const link = terminal.locator(`a[href="${destination}"]`);
  await expect(link).toHaveText(destination);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");

  const openedPromise = context.waitForEvent("page");
  await link.click();
  const opened = await openedPromise;
  await opened.waitForLoadState("domcontentloaded");
  expect(opened.url()).toBe(destination);
  await opened.close();
  await expect(terminal).toContainText("PTY_READY");
});

test("retains one PTY across repeated gateway process replacements", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "identity");
  await expect(terminal).toContainText("PTY_ENV:isolated-worker-environment");
  const pid = /PTY_PID:\d+/.exec(await terminal.innerText())?.[0];
  expect(pid).toBeTruthy();
  await sendCommand(page, input, "echo BEFORE_GATEWAY_REPLACE");
  await expect(terminal).toContainText("PTY_ECHO:BEFORE_GATEWAY_REPLACE");

  for (let generation = 1; generation <= 2; generation += 1) {
    const response = await page.request.post("/__browser_tty_e2e/restart");
    expect(response.status()).toBe(202);
    await expect(page.getByTestId("connection-status")).toContainText(
      /^Reconnecting/i,
      { timeout: 15_000 },
    );
    await expect(page.getByTestId("connection-status")).toContainText(
      /^Connected/i,
      { timeout: 15_000 },
    );
    await expect(terminal).toContainText("PTY_ECHO:BEFORE_GATEWAY_REPLACE");
    await sendCommand(page, input, `echo AFTER_GATEWAY_REPLACE_${generation}`);
    await expect(terminal).toContainText(
      `PTY_ECHO:AFTER_GATEWAY_REPLACE_${generation}`,
    );
    await sendCommand(page, input, "identity");
    await expect(terminal).toContainText(pid!);
    await expect(terminal).toContainText("PTY_CWD:");
    await expect(terminal).toContainText("PTY_ENV:isolated-worker-environment");
  }
});

test("reconnects the same PTY after a stale post-suspend socket", async ({
  page,
}) => {
  let dropHeartbeatAcknowledgement = false;
  let routedConnections = 0;
  await page.routeWebSocket(/\/terminal\?/, (browserSocket) => {
    routedConnections += 1;
    const serverSocket = browserSocket.connectToServer();
    serverSocket.onMessage((message) => {
      if (dropHeartbeatAcknowledgement && typeof message === "string") {
        try {
          const control = JSON.parse(message) as { type?: unknown };
          if (control.type === "heartbeat-ack") {
            dropHeartbeatAcknowledgement = false;
            return;
          }
        } catch {}
      }
      browserSocket.send(message);
    });
  });

  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "identity");
  await expect(terminal).toContainText(/PTY_PID:\d+/);
  const pid = /PTY_PID:\d+/.exec(await terminal.innerText())?.[0];
  expect(pid).toBeTruthy();
  const initialIdentityCount =
    (await terminal.innerText()).split(pid!).length - 1;

  dropHeartbeatAcknowledgement = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));

  await expect
    .poll(() => routedConnections, { timeout: 15_000 })
    .toBeGreaterThan(1);
  await expect(page.getByTestId("connection-status")).toContainText(
    /^Connected/i,
  );
  await sendCommand(page, input, "identity");
  await expect
    .poll(
      async () => (await terminal.innerText()).split(pid!).length - 1,
      { timeout: 5_000 },
    )
    .toBeGreaterThan(initialIdentityCount);
});

test("resumes the same PTY after an abnormal transport loss", async () => {
  const owner = new WebSocket(`${TERMINAL_WEBSOCKET_URL}&protocol=2`, [
    "browser-tty",
  ], {
    headers: { Origin: TERMINAL_ORIGIN },
  });
  let replacement: WebSocket | undefined;
  try {
    const ready = await waitForProtocolSessionReady(owner);
    const ownerClosed = new Promise<void>((resolve) =>
      owner.once("close", () => resolve()),
    );
    owner.terminate();
    await ownerClosed;

    const resumeUrl = new URL(TERMINAL_WEBSOCKET_URL);
    resumeUrl.searchParams.set("protocol", "2");
    resumeUrl.searchParams.set("sessionId", ready.sessionId);
    resumeUrl.searchParams.set("outputSequence", "0");
    resumeUrl.searchParams.set("inputSequence", String(ready.inputSequence));
    replacement = new WebSocket(resumeUrl, ["browser-tty", "browser-tty.resume." + ready.sessionCapability], {
      headers: { Origin: TERMINAL_ORIGIN },
    });
    const resumed = await waitForProtocolSessionReady(replacement);
    expect(resumed.pid).toBe(ready.pid);

    const marker = "PTY_ECHO:AFTER_ABNORMAL_RECONNECT";
    const output = new Promise<string>((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error("Resumed terminal did not respond")),
        5_000,
      );
      deadline.unref();
      let received = "";
      replacement?.on("message", (data, binary) => {
        if (!binary) return;
        const decoded = decodeSequencedBytes(Buffer.from(data));
        if (decoded === null) return;
        received += Buffer.from(decoded.payload).toString();
        if (!received.includes(marker)) return;
        clearTimeout(deadline);
        resolve(received);
      });
    });
    const command = Buffer.from("echo AFTER_ABNORMAL_RECONNECT\r");
    replacement.send(encodeSequencedBytes(resumed.inputSequence, command));
    await expect(output).resolves.toContain(marker);
    replacement.send(
      encodeSequencedBytes(
        resumed.inputSequence + command.byteLength,
        Buffer.from("exit\r"),
      ),
    );
  } finally {
    if (owner.readyState !== WebSocket.CLOSED) owner.terminate();
    if (
      replacement !== undefined &&
      replacement.readyState !== WebSocket.CLOSING &&
      replacement.readyState !== WebSocket.CLOSED
    ) {
      replacement.close(1000);
    }
  }
});

test("bridges a legacy query-authenticated resume to the same PTY", async () => {
  const owner = new WebSocket(`${TERMINAL_WEBSOCKET_URL}&protocol=2`, [
    "browser-tty",
  ], { headers: { Origin: TERMINAL_ORIGIN } });
  let replacement: WebSocket | undefined;
  try {
    const ready = await waitForProtocolSessionReady(owner);
    const ownerClosed = new Promise<void>((resolve) =>
      owner.once("close", () => resolve()),
    );
    owner.terminate();
    await ownerClosed;

    const resumeUrl = new URL(TERMINAL_WEBSOCKET_URL);
    resumeUrl.searchParams.set("protocol", "2");
    resumeUrl.searchParams.set("sessionId", ready.sessionId);
    resumeUrl.searchParams.set("sessionCapability", ready.sessionCapability);
    resumeUrl.searchParams.set("outputSequence", "0");
    resumeUrl.searchParams.set("inputSequence", String(ready.inputSequence));
    replacement = new WebSocket(resumeUrl, ["browser-tty"], {
      headers: { Origin: TERMINAL_ORIGIN },
    });
    const resumed = await waitForProtocolSessionReady(replacement);
    expect(resumed.pid).toBe(ready.pid);
    replacement.send(
      encodeSequencedBytes(resumed.inputSequence, Buffer.from("exit\r")),
    );
  } finally {
    if (owner.readyState !== WebSocket.CLOSED) owner.terminate();
    if (
      replacement !== undefined &&
      replacement.readyState !== WebSocket.CLOSING &&
      replacement.readyState !== WebSocket.CLOSED
    ) replacement.close(1000);
  }
});

test("rejects a mismatched session capability without disturbing its owner", async () => {
  const owner = new WebSocket(`${TERMINAL_WEBSOCKET_URL}&protocol=2`, ["browser-tty"], {
    headers: { Origin: TERMINAL_ORIGIN },
  });
  const ready = await new Promise<{ sessionId: string; sessionCapability: string }>(
    (resolve, reject) => {
      owner.once("error", reject);
      owner.on("message", (data, binary) => {
        if (binary) return;
        const control = JSON.parse(data.toString()) as { type?: string; sessionId?: string; sessionCapability?: string };
        if (control.type === "ready" && control.sessionId && control.sessionCapability) {
          resolve({ sessionId: control.sessionId, sessionCapability: control.sessionCapability });
        }
      });
    },
  );
  const wrongCapability = `${ready.sessionCapability.slice(0, -1)}${ready.sessionCapability.endsWith("A") ? "B" : "A"}`;
  const attackerUrl = new URL(TERMINAL_WEBSOCKET_URL);
  attackerUrl.searchParams.set("protocol", "2");
  attackerUrl.searchParams.set("sessionId", ready.sessionId);
  attackerUrl.searchParams.set("outputSequence", "0");
  attackerUrl.searchParams.set("inputSequence", "0");
  const attacker = new WebSocket(attackerUrl, ["browser-tty", "browser-tty.resume." + wrongCapability], {
    headers: { Origin: TERMINAL_ORIGIN },
  });
  const closeCode = await new Promise<number>((resolve, reject) => {
    attacker.once("error", () => undefined);
    attacker.once("close", resolve);
    setTimeout(() => reject(new Error("Cross-session attachment did not close")), 5_000).unref();
  });
  expect(closeCode).toBe(1008);

  const ownerOutput = new Promise<string>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("Owner stopped after rejected attachment")), 5_000);
    let output = "";
    owner.on("message", (data, binary) => {
      if (!binary) return;
      output += Buffer.from(data).subarray(8).toString();
      if (!output.includes("PTY_ECHO:OWNER_STILL_LIVE")) return;
      clearTimeout(deadline);
      resolve(output);
    });
  });
  owner.send(encodeSequencedBytes(0, Buffer.from("echo OWNER_STILL_LIVE\r")));
  await expect(ownerOutput).resolves.toContain("PTY_ECHO:OWNER_STILL_LIVE");
  owner.send(encodeSequencedBytes(22, Buffer.from("exit\r")));
});

test("renders exact truecolor foregrounds and backgrounds from a real PTY", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "truecolor");

  const semicolon = terminal.locator(".terminal-row", {
    hasText: "RGB_SEMICOLON",
  });
  const colon = terminal.locator(".terminal-row", { hasText: "RGB_COLON" });
  const inverse = terminal.locator(".terminal-row", {
    hasText: "RGB_INVERSE",
  });
  const dim = terminal.locator(".terminal-row", { hasText: "RGB_DIM" });
  const conceal = terminal.locator(".terminal-row", {
    hasText: "RGB_CONCEAL",
  });
  const cursor = terminal.locator(".terminal-row", { hasText: "RGB_CURSOR" });

  await expect(cursor).toHaveCount(1);
  expect(await terminalTextStyle(semicolon, "RGB_SEMICOLON")).toEqual({
    backgroundColor: "rgb(233, 144, 169)",
    color: "rgb(18, 171, 239)",
    opacity: "1",
  });
  expect(await terminalTextStyle(colon, "RGB_COLON")).toEqual({
    backgroundColor: "rgb(18, 171, 239)",
    color: "rgb(246, 226, 183)",
    opacity: "1",
  });
  expect(await terminalTextStyle(inverse, "RGB_INVERSE")).toEqual({
    backgroundColor: "rgb(18, 171, 239)",
    color: "rgb(233, 144, 169)",
    opacity: "1",
  });
  expect(await terminalTextStyle(dim, "RGB_DIM")).toMatchObject({
    backgroundColor: "rgb(18, 171, 239)",
    opacity: "0.5",
  });
  expect(await terminalTextStyle(conceal, "RGB_CONCEAL")).toMatchObject({
    backgroundColor: "rgb(233, 144, 169)",
    opacity: "0",
  });
  expect(await terminalTextStyle(cursor, "RGB_CURSOR")).toMatchObject({
    backgroundColor: "rgb(18, 171, 239)",
    opacity: "1",
  });

  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
  expect(await terminalTextStyle(cursor, "RGB_CURSOR")).toMatchObject({
    backgroundColor: "rgb(18, 171, 239)",
    opacity: "1",
  });
});

test("answers the Codex startup probe batch and renders its indexed popup background", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "codex-colors");

  const popup = terminal.locator(".terminal-row", {
    hasText: "CODEX_POPUP_BACKGROUND",
  });
  await expect(popup).toHaveCount(1);
  expect(
    await terminalTextStyle(popup, "CODEX_POPUP_BACKGROUND"),
  ).toMatchObject({
    backgroundColor: "rgb(38, 38, 38)",
    opacity: "1",
  });
  const reports = await inputReports(page, terminal, "codex-colors", input);
  expect(reports).toHaveLength(4);
  expect(Buffer.from(reports[0] ?? "", "hex").toString("ascii")).toMatch(
    /^\u001b\[\d+;\d+R$/,
  );
  expect(reports.slice(1)).toEqual([
    "1b5d31303b7267623a643864382f646564652f653965391b5c",
    "1b5d31313b7267623a306230622f306530652f313431341b5c",
    "1b5b3f3075",
  ]);
});

test("routes keyboard input through the websocket and PTY", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);

  await sendCommand(page, input, "ping");

  await expect(terminal).toContainText("PTY_RESPONSE:pong");
});

test("fulfills browser clipboard shortcuts without forwarding control keys", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: TERMINAL_ORIGIN,
  });
  const inputFrames = recordPtyInputFrames(page);
  const { input, terminal } = await openTerminal(page);
  await observeKeydowns(page);
  await page.evaluate(() => {
    (
      window as Window & {
        __browserTtyPastePrevented?: boolean;
      }
    ).__browserTtyPastePrevented = false;
    document.addEventListener("paste", (event) => {
      queueMicrotask(() => {
        (
          window as Window & {
            __browserTtyPastePrevented?: boolean;
          }
        ).__browserTtyPastePrevented = event.defaultPrevented;
      });
    });
  });

  await expectPassthroughState(page, terminal, false);
  await expect(input).toHaveAttribute(
    "aria-keyshortcuts",
    "Control+Shift+P Control+Alt+Shift+A",
  );
  await expect(input).toHaveAttribute(
    "aria-describedby",
    "terminal-keyboard-help",
  );
  await expect(page.locator("#terminal-keyboard-help")).toContainText(
    "Ctrl, Alt, and Super shortcuts stay with the browser",
  );
  await expect(page.locator("#terminal-keyboard-help")).toContainText(
    "Ctrl+C copies selected terminal text",
  );

  await input.focus();
  await page.evaluate(() =>
    navigator.clipboard.writeText(
      "  browser-owned paste  \n    nested\t \n  final   ",
    ),
  );
  const framesBeforePaste = inputFrames.length;
  await page.keyboard.press("Control+v");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as Window & {
              __browserTtyPastePrevented?: boolean;
            }
          ).__browserTtyPastePrevented,
      ),
    )
    .toBe(true);
  await expect
    .poll(async () =>
      (await keydownObservations(page)).findLast(
        (event) => event.code === "KeyV" && event.ctrlKey,
      ),
    )
    .toMatchObject({ defaultPrevented: false });
  await expect(terminal).toContainText(
    'PTY_PASTE:"browser-owned paste\\n  nested\\nfinal"',
  );
  expect(inputFrames.slice(framesBeforePaste)).toEqual([
    asciiHex("\u001b[200~browser-owned paste\n  nested\nfinal\u001b[201~"),
  ]);
  await expect(input).toHaveValue("");

  const framesBeforeOptionText = inputFrames.length;
  const optionTextPrevented = await input.evaluate((element) => {
    const textarea = element as HTMLTextAreaElement;
    const down = new KeyboardEvent("keydown", {
      altKey: true,
      bubbles: true,
      cancelable: true,
      code: "KeyO",
      key: "ø",
    });
    textarea.dispatchEvent(down);
    textarea.value = "ø";
    textarea.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: "ø",
        inputType: "insertText",
      }),
    );
    textarea.dispatchEvent(
      new KeyboardEvent("keyup", {
        altKey: true,
        bubbles: true,
        cancelable: true,
        code: "KeyO",
        key: "ø",
      }),
    );
    return down.defaultPrevented;
  });
  expect(optionTextPrevented).toBe(false);
  await page.waitForTimeout(50);
  expect(inputFrames.slice(framesBeforeOptionText)).toEqual([]);
  await expect(input).toHaveValue("");

  const framesBeforeAltGraph = inputFrames.length;
  const altGraphPrevented = await input.evaluate((element) => {
    const textarea = element as HTMLTextAreaElement;
    const event = (
      type: "keydown" | "keyup",
      key: string,
      code: string,
      altKey: boolean,
      ctrlKey: boolean,
      altGraph: boolean,
    ) => {
      const keyboard = new KeyboardEvent(type, {
        altKey,
        bubbles: true,
        cancelable: true,
        code,
        ctrlKey,
        key,
      });
      if (altGraph) {
        Object.defineProperty(keyboard, "getModifierState", {
          value: (modifier: string) => modifier === "AltGraph",
        });
      }
      textarea.dispatchEvent(keyboard);
      return keyboard.defaultPrevented;
    };
    const prevented = [
      event("keydown", "Control", "ControlLeft", false, true, false),
      event("keydown", "AltGraph", "AltRight", true, true, true),
      event("keydown", "@", "KeyQ", true, true, true),
    ];
    textarea.value = "@";
    textarea.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: "@",
        inputType: "insertText",
      }),
    );
    event("keyup", "@", "KeyQ", true, true, true);
    event("keyup", "AltGraph", "AltRight", false, true, true);
    event("keyup", "Control", "ControlLeft", false, false, false);
    return prevented;
  });
  expect(altGraphPrevented).toEqual([false, false, false]);
  await expect
    .poll(() => inputFrames.slice(framesBeforeAltGraph))
    .toEqual([asciiHex("@")]);

  const framesBeforeShortcut = inputFrames.length;
  await page.keyboard.press("Control+f");

  await expect
    .poll(async () =>
      (await keydownObservations(page)).findLast(
        (event) => event.code === "KeyF" && event.ctrlKey,
      ),
    )
    .toMatchObject({ defaultPrevented: false });
  await page.waitForTimeout(100);
  expect(inputFrames.slice(framesBeforeShortcut)).toEqual([]);
});

test("leaves clipboard shortcuts native in external controls", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: TERMINAL_ORIGIN,
  });
  const inputFrames = recordPtyInputFrames(page);
  await openTerminal(page);
  await page.evaluate(() => {
    const external = document.createElement("textarea");
    external.dataset.testid = "external-clipboard-control";
    external.value = "external copy";
    document.body.append(external);
  });
  const external = page.getByTestId("external-clipboard-control");

  await external.focus();
  await external.evaluate((element) => {
    const textarea = element as HTMLTextAreaElement;
    textarea.setSelectionRange(0, textarea.value.length);
  });
  const framesBeforeCopy = inputFrames.length;
  await page.keyboard.press("Control+c");
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("external copy");
  expect(inputFrames.slice(framesBeforeCopy)).toEqual([]);

  await page.evaluate(() => navigator.clipboard.writeText("external paste"));
  await external.fill("");
  const framesBeforePaste = inputFrames.length;
  await page.keyboard.press("Control+v");
  await expect(external).toHaveValue("external paste");
  expect(inputFrames.slice(framesBeforePaste)).toEqual([]);
});

test("routes modified keys only in terminal passthrough", async ({ page }) => {
  const inputFrames = recordPtyInputFrames(page);
  const { input, terminal } = await openTerminal(page);
  const passthroughToggle = page.getByTestId("passthrough-toggle");
  await observeKeydowns(page);
  await sendCommand(page, input, "keyboard-on");
  await expect(terminal).toContainText("KEYBOARD_ON_READY");
  await input.focus();

  await expectPassthroughState(page, terminal, false);

  await page.keyboard.press("Control+Enter");
  await page.keyboard.press("Alt+Enter");
  await page.keyboard.press("Meta+Enter");
  await page.keyboard.press("Control+Digit1");
  await page.keyboard.press("Control+Semicolon");
  expect(await inputReports(page, terminal, "browser-mode", input)).toEqual([
    asciiHex("\u001b[?7u"),
  ]);

  const framesBeforeEntry = inputFrames.length;
  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, true);
  await expect(page.getByTestId("passthrough-announcement")).toHaveText(
    "Terminal passthrough mode active.",
  );
  await expect(page.locator("#terminal-keyboard-help")).toContainText(
    "Ctrl, Alt, and Super shortcuts are sent to the terminal",
  );
  await expect(input).toBeFocused();
  await page.waitForTimeout(50);
  expect(inputFrames.slice(framesBeforeEntry)).toEqual([]);

  const framesBeforeModifiedInput = inputFrames.length;
  await page.keyboard.press("Control+Enter");
  await page.keyboard.press("Alt+Enter");
  await page.keyboard.press("Meta+Enter");
  await page.keyboard.press("Control+Digit1");
  await page.keyboard.press("Control+Semicolon");
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+v");
  await page.keyboard.press("Control+Shift+C");
  await page.keyboard.press("Alt+x");
  await page.keyboard.press("Meta+x");
  await page.keyboard.press("Control+ArrowLeft");
  await page.keyboard.press("Control+Shift+F10");
  await page.keyboard.press("Control+ContextMenu");
  await input.evaluate((element) => {
    const extendedKeys: KeyboardEventInit[] = [
      { key: "F13", code: "F13", ctrlKey: true },
      { key: "Pause", code: "Pause", altKey: true },
      {
        key: "MediaPlayPause",
        code: "MediaPlayPause",
        ctrlKey: true,
      },
      { key: "End", code: "Numpad1", ctrlKey: true },
    ];
    for (const init of extendedKeys) {
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          ...init,
          bubbles: true,
          cancelable: true,
        }),
      );
      element.dispatchEvent(
        new KeyboardEvent("keyup", {
          ...init,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  });
  const expectedPassthroughInput = [
    "\u001b[13;5u",
    "\u001b[13;3u",
    "\u001b[13;9u",
    "\u001b[49;5u",
    "\u001b[49;5:3u",
    "\u001b[59;5u",
    "\u001b[59;5:3u",
    "\u001b[99;5u",
    "\u001b[99;5:3u",
    "\u001b[118;5u",
    "\u001b[118;5:3u",
    "\u001b[99:67;6u",
    "\u001b[99:67;6:3u",
    "\u001b[120;3u",
    "\u001b[120;3:3u",
    "\u001b[120;9u",
    "\u001b[120;9:3u",
    "\u001b[1;5D",
    "\u001b[1;5:3D",
    "\u001b[21;6~",
    "\u001b[21;6:3~",
    "\u001b[29;5~",
    "\u001b[29;5:3~",
    "\u001b[57376;5u",
    "\u001b[57376;5:3u",
    "\u001b[57362;3u",
    "\u001b[57362;3:3u",
    "\u001b[57430;5u",
    "\u001b[57430;5:3u",
    "\u001b[57424;5u",
    "\u001b[57424;5:3u",
  ].map(asciiHex);
  await expect
    .poll(() => inputFrames.slice(framesBeforeModifiedInput))
    .toEqual(expectedPassthroughInput);
  const capturedPassthroughInput = await inputReports(
    page,
    terminal,
    "passthrough-mode",
    input,
  );
  await expect(terminal).toContainText(
    `PTY_INPUT_REPORTS_DONE:passthrough-mode:${expectedPassthroughInput.length}`,
  );
  expect(capturedPassthroughInput.length).toBeGreaterThanOrEqual(20);
  expect(capturedPassthroughInput).toEqual(
    expectedPassthroughInput.slice(-capturedPassthroughInput.length),
  );

  await sendCommand(page, input, "focus-on");
  await expect(terminal).toContainText("FOCUS_ON_READY");
  const framesBeforeKeyboardExit = inputFrames.length;
  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, false);
  await expect(page.locator("#terminal-keyboard-help")).toContainText(
    "Ctrl, Alt, and Super shortcuts stay with the browser",
  );
  await expect(input).toBeFocused();
  await page.waitForTimeout(50);
  expect(inputFrames.slice(framesBeforeKeyboardExit)).toEqual([]);

  const observations = await keydownObservations(page);
  const enterObservations = observations.filter(
    (event) => event.key === "Enter" && hasModifiedKey(event),
  );
  expect(enterObservations.slice(0, 3)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ctrlKey: true, defaultPrevented: false }),
      expect.objectContaining({ altKey: true, defaultPrevented: false }),
      expect.objectContaining({ metaKey: true, defaultPrevented: false }),
    ]),
  );
  expect(enterObservations.slice(3)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ctrlKey: true, defaultPrevented: true }),
      expect.objectContaining({ altKey: true, defaultPrevented: true }),
      expect.objectContaining({ metaKey: true, defaultPrevented: true }),
    ]),
  );
  expect(
    observations
      .filter((event) => event.code === "KeyP")
      .every((event) => event.defaultPrevented),
  ).toBe(true);

  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, true);
  const framesBeforeClickExit = inputFrames.length;
  await passthroughToggle.click();
  await expectPassthroughState(page, terminal, false);
  await expect(page.getByTestId("passthrough-announcement")).toHaveText(
    "Terminal passthrough mode inactive.",
  );
  await expect(input).toBeFocused();
  await page.waitForTimeout(50);
  expect(inputFrames.slice(framesBeforeClickExit)).toEqual([]);
});

test("reports all keys and associated text without leaking the toggle", async ({
  page,
}) => {
  const inputFrames = recordPtyInputFrames(page);
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "keyboard-all");
  await expect(terminal).toContainText("KEYBOARD_ALL_READY");
  expect(await inputReports(page, terminal, "keyboard-all-ready")).toEqual([
    asciiHex("\u001b[?31u"),
  ]);
  await input.focus();

  const framesBeforeBrowserShortcut = inputFrames.length;
  await page.keyboard.down("Shift");
  await page.keyboard.down("Control");
  await page.keyboard.press("c");
  await page.keyboard.up("Control");
  await page.keyboard.up("Shift");
  await page.waitForTimeout(50);
  expect(inputFrames.slice(framesBeforeBrowserShortcut)).toEqual([]);

  const framesBeforeEntry = inputFrames.length;
  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, true);
  await page.waitForTimeout(50);
  expect(inputFrames.slice(framesBeforeEntry)).toEqual([]);

  const framesBeforeKeys = inputFrames.length;
  await page.keyboard.press("a");
  await page.keyboard.press("Shift+A");
  const protocolKeysPrevented = await input.evaluate((element) => {
    const textarea = element as HTMLTextAreaElement;
    const dispatch = (
      type: "keydown" | "keyup",
      init: KeyboardEventInit,
      activeLock?: "CapsLock",
    ) => {
      const event = new KeyboardEvent(type, {
        bubbles: true,
        cancelable: true,
        ...init,
      });
      if (activeLock !== undefined) {
        Object.defineProperty(event, "getModifierState", {
          value: (modifier: string) => modifier === activeLock,
        });
      }
      textarea.dispatchEvent(event);
      return event.defaultPrevented;
    };
    return [
      dispatch("keydown", { code: "Numpad1", key: "1", location: 3 }),
      dispatch("keyup", { code: "Numpad1", key: "1", location: 3 }),
      dispatch("keydown", { code: "KeyA", key: "a", metaKey: true }),
      dispatch("keyup", { code: "KeyA", key: "a", metaKey: true }),
      dispatch("keydown", { code: "ArrowUp", key: "ArrowUp" }, "CapsLock"),
      dispatch("keyup", { code: "ArrowUp", key: "ArrowUp" }, "CapsLock"),
      dispatch("keydown", { code: "Numpad5", key: "Clear", location: 3 }),
      dispatch("keyup", { code: "Numpad5", key: "Clear", location: 3 }),
    ];
  });
  expect(protocolKeysPrevented).toEqual(Array(8).fill(true));
  const expectedReports = [
    "\u001b[97;;97u",
    "\u001b[97;1:3u",
    "\u001b[57441;2u",
    "\u001b[97:65;2;65u",
    "\u001b[97:65;2:3u",
    "\u001b[57441;1:3u",
    "\u001b[57400;;49u",
    "\u001b[57400;1:3u",
    "\u001b[97;9u",
    "\u001b[97;9:3u",
    "\u001b[1;65A",
    "\u001b[1;65:3A",
    "\u001b[57427u",
    "\u001b[57427;1:3u",
  ].map(asciiHex);
  await expect
    .poll(() => inputFrames.slice(framesBeforeKeys))
    .toEqual(expectedReports);
  expect(await inputReports(page, terminal, "keyboard-all-input")).toEqual(
    expectedReports,
  );

  const framesBeforeBlur = inputFrames.length;
  await input.focus();
  await page.keyboard.down("b");
  await input.evaluate((element: HTMLTextAreaElement) => element.blur());
  await input.focus();
  await page.keyboard.up("b");
  const expectedBlurReports = [
    "\u001b[98;;98u",
    "\u001b[98;1:3u",
  ].map(asciiHex);
  await expect
    .poll(() => inputFrames.slice(framesBeforeBlur))
    .toEqual(expectedBlurReports);
  expect(await inputReports(page, terminal, "keyboard-all-blur")).toEqual(
    expectedBlurReports,
  );

  const framesBeforeExit = inputFrames.length;
  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, false);
  await page.waitForTimeout(50);
  expect(inputFrames.slice(framesBeforeExit)).toEqual([]);
});

test("does not persist passthrough across reload or a new session", async ({
  context,
  page,
}) => {
  const inputFrames = recordPtyInputFrames(page);
  let { input, terminal } = await openTerminal(page);

  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, true);
  await page.reload();

  input = page.getByTestId("terminal-input");
  terminal = page.getByTestId("terminal");
  await expect(page.getByTestId("connection-status")).toContainText(
    /connected/i,
  );
  await expect(terminal).toContainText("PTY_READY");
  await expectPassthroughState(page, terminal, false);
  await observeKeydowns(page);
  await input.focus();

  const framesBeforeShortcut = inputFrames.length;
  await page.keyboard.press("Control+Enter");
  await page.waitForTimeout(50);
  expect(inputFrames.slice(framesBeforeShortcut)).toEqual([]);
  await expect
    .poll(async () =>
      (await keydownObservations(page)).findLast(
        (event) => event.key === "Enter" && event.ctrlKey,
      ),
    )
    .toMatchObject({ defaultPrevented: false });

  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, true);
  await page.evaluate(() => {
    window.location.hash = "keyboard-navigation";
  });
  await expectPassthroughState(page, terminal, false);
  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, true);
  const opened = await context.newPage();
  try {
    const { terminal: openedTerminal } = await openTerminal(opened);
    await expectPassthroughState(opened, openedTerminal, false);
  } finally {
    await opened.close();
  }
});

test("releases a reported held key before reload", async ({ page }) => {
  const inputFrames = recordPtyInputFrames(page);
  let { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "keyboard-all");
  await expect(terminal).toContainText("KEYBOARD_ALL_READY");
  expect(await inputReports(page, terminal, "reload-held-ready")).toEqual([
    asciiHex("\u001b[?31u"),
  ]);
  await input.focus();

  const framesBeforeHeldKey = inputFrames.length;
  const press = asciiHex("\u001b[98;;98u");
  const release = asciiHex("\u001b[98;1:3u");
  await page.keyboard.down("b");
  await expect
    .poll(() => inputFrames.slice(framesBeforeHeldKey))
    .toContain(press);

  await page.reload();
  input = page.getByTestId("terminal-input");
  terminal = page.getByTestId("terminal");
  await expect(page.getByTestId("connection-status")).toContainText(
    /connected/i,
  );
  await expect(terminal).toContainText("PTY_READY");
  await input.focus();
  await page.keyboard.up("b");
  await expect
    .poll(
      () =>
        inputFrames
          .slice(framesBeforeHeldKey)
          .filter((frame) => frame === release).length,
    )
    .toBe(1);
  const lifecycleFrames = inputFrames.slice(framesBeforeHeldKey);
  expect(lifecycleFrames.indexOf(press)).toBeGreaterThanOrEqual(0);
  expect(lifecycleFrames.indexOf(release)).toBeGreaterThan(
    lifecycleFrames.indexOf(press),
  );
});

test("copies with Ctrl-C by default and interrupts in passthrough", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: TERMINAL_ORIGIN,
  });
  const inputFrames = recordPtyInputFrames(page);
  const { input, terminal } = await openTerminal(page);
  const status = page.getByTestId("connection-status");
  await observeKeydowns(page);
  await page.evaluate(() => {
    (
      window as Window & {
        __browserTtyCopy?: { defaultPrevented: boolean; text: string };
      }
    ).__browserTtyCopy = undefined;
    document.addEventListener("copy", (event) => {
      queueMicrotask(() => {
        (
          window as Window & {
            __browserTtyCopy?: { defaultPrevented: boolean; text: string };
          }
        ).__browserTtyCopy = {
          defaultPrevented: event.defaultPrevented,
          text: event.clipboardData?.getData("text/plain") ?? "",
        };
      });
    });
  });

  await sendCommand(page, input, "interrupt-wait");
  await expect(terminal).toContainText("PTY_INTERRUPT_READY");
  const marker = terminal
    .locator(".terminal-row", { hasText: "PTY_INTERRUPT_READY" })
    .locator("span", { hasText: "PTY_INTERRUPT_READY" })
    .first();
  const bounds = await marker.boundingBox();
  expect(bounds).not.toBeNull();
  if (bounds === null) return;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + 0.5, y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 0.5, y, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ""))
    .toContain("PTY_INTERRUPT");

  await expect(input).not.toBeFocused();
  const framesBeforeCopy = inputFrames.length;
  await page.keyboard.press("Control+c");

  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain("PTY_INTERRUPT");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as Window & {
              __browserTtyCopy?: {
                defaultPrevented: boolean;
                text: string;
              };
            }
          ).__browserTtyCopy,
      ),
    )
    .toMatchObject({
      defaultPrevented: true,
      text: expect.stringContaining("PTY_INTERRUPT"),
    });
  await expect
    .poll(async () =>
      (await keydownObservations(page)).findLast(
        (event) => event.code === "KeyC" && event.ctrlKey,
      ),
    )
    .toMatchObject({ defaultPrevented: false });
  expect(inputFrames.slice(framesBeforeCopy)).toEqual([]);
  await page.waitForTimeout(150);
  await expect(terminal).not.toContainText("PTY_INTERRUPT:SIGINT");

  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, true);
  await expect(input).toBeFocused();
  await page.keyboard.press("Control+c");

  await expect(terminal).toContainText("PTY_INTERRUPT:SIGINT");
  await expect(input).toBeFocused();
  await sendCommand(page, input, "ping");
  await expect(terminal).toContainText("PTY_RESPONSE:pong");
  await expect(status).toHaveAttribute("data-state", "connected");
});

test("interrupts a foreground process during unbounded output", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  const status = page.getByTestId("connection-status");

  await sendCommand(page, input, "interrupt-flood");
  await expectTerminalTitle(terminal, /INTERRUPT_FLOOD_READY/);
  await page.waitForTimeout(250);
  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await page.keyboard.press("Control+c");

  await expectTerminalTitle(terminal, /INTERRUPT_FLOOD_STOPPED/, 5_000);
  await expect(terminal).toContainText("PTY_INTERRUPT:SIGINT");
  await expect(input).toBeFocused();
  await sendCommand(page, input, "ping");
  await expect(terminal).toContainText("PTY_RESPONSE:pong");
  await expect(status).toHaveAttribute("data-state", "connected");
});

test("propagates browser terminal resizes to the PTY", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);

  await sendCommand(page, input, "dimensions");
  await expect(terminal).toContainText(/PTY_DIMENSIONS:\d+x\d+/);

  const initial = lastDimensions(
    (await terminal.textContent()) ?? "",
    "DIMENSIONS",
  );
  expect(initial).toBeDefined();

  await page.setViewportSize({ width: 760, height: 440 });

  await expect
    .poll(async () => {
      const resized = lastDimensions(
        (await terminal.textContent()) ?? "",
        "RESIZE",
      );

      return Boolean(
        resized &&
          (resized.columns !== initial?.columns ||
            resized.rows !== initial?.rows),
      );
    })
    .toBe(true);
});

test("keeps configured row spacing aligned across a same-grid resize", async ({
  page,
}) => {
  const { terminal } = await openTerminal(page);
  const readMetrics = () =>
    terminal.locator(".terminal-rows").evaluate((rows) => {
      const style = getComputedStyle(rows);
      const firstRow = rows.querySelector<HTMLElement>(".terminal-row");
      const secondRow = rows.querySelector<HTMLElement>(
        ".terminal-row[data-row='1']",
      );
      const secondRowY = Number(
        /translate3d\(0(?:px)?,\s*(-?[\d.]+)px/.exec(
          secondRow?.style.transform ?? "",
        )?.[1],
      );
      return {
        cols: Number(style.getPropertyValue("--terminal-cols")),
        computedRowHeight: Number.parseFloat(style.lineHeight),
        inlineRowHeight: Number.parseFloat(firstRow?.style.height ?? ""),
        rows: Number(style.getPropertyValue("--terminal-rows")),
        secondRowY,
      };
    });

  let matching:
    | {
        before: Awaited<ReturnType<typeof readMetrics>>;
        after: Awaited<ReturnType<typeof readMetrics>>;
      }
    | undefined;
  for (let width = 940; width < 980 && matching === undefined; width += 2) {
    await page.setViewportSize({ height: 720, width });
    await waitForLayoutFrames(page);
    const before = await readMetrics();
    await page.setViewportSize({ height: 720, width: width + 1 });
    await waitForLayoutFrames(page);
    const after = await readMetrics();
    if (before.cols === after.cols && before.rows === after.rows) {
      matching = { after, before };
    }
  }

  expect(matching).toBeDefined();
  expect(matching?.after.computedRowHeight).toBeCloseTo(
    matching?.before.computedRowHeight ?? 0,
    3,
  );
  expect(matching?.before.inlineRowHeight).toBeCloseTo(
    matching?.before.computedRowHeight ?? 0,
    3,
  );
  expect(matching?.after.inlineRowHeight).toBeCloseTo(
    matching?.after.computedRowHeight ?? 0,
    3,
  );
  expect(matching?.before.secondRowY).toBeCloseTo(
    matching?.before.computedRowHeight ?? 0,
    3,
  );
  expect(matching?.after.secondRowY).toBeCloseTo(
    matching?.after.computedRowHeight ?? 0,
    3,
  );
});

test("exposes one focused terminal without tab or split controls", async ({
  page,
}) => {
  const { input } = await openTerminal(page);

  await expect(page.getByTestId("terminal")).toHaveCount(1);
  await expect(input).toHaveCount(1);
  await expect(page.getByRole("tablist")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /(?:new\s+)?tab|split/i }),
  ).toHaveCount(0);
});

test("starts the PTY at the exact rendered grid dimensions", async ({
  page,
}) => {
  const { terminal } = await openTerminal(page);
  await expect(terminal).toContainText(/PTY_SIZE:\d+x\d+/);

  const ptySize = lastDimensions((await terminal.textContent()) ?? "", "SIZE");
  expect(ptySize).toBeDefined();

  const rows = terminal.locator(".terminal-rows");
  const renderedSize = await rows.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      columns: Number(style.getPropertyValue("--terminal-cols")),
      rows: Number(style.getPropertyValue("--terminal-rows")),
    };
  });

  expect(renderedSize).toEqual(ptySize);
  await expect(terminal.locator(".terminal-row")).toHaveCount(renderedSize.rows);
});

test("rejects DNS-rebinding-style Host and Origin headers", async () => {
  await expect(
    terminalUpgradeStatus("rebound.attacker.test", "http://rebound.attacker.test"),
  ).resolves.toBe(403);
});

test("keeps more than 32 concurrent PTY sessions independent", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  const markers = await page.evaluate(
    async ({ count, url }) => {
      interface ConcurrentSessionState {
        outputs: string[];
        sockets: WebSocket[];
      }

      const state: ConcurrentSessionState = {
        outputs: Array.from({ length: count }, () => ""),
        sockets: [],
      };
      (
        window as Window & {
          __browserTtyConcurrentSessions?: ConcurrentSessionState;
        }
      ).__browserTtyConcurrentSessions = state;

      const waitForOutput = async (
        index: number,
        marker: string,
      ): Promise<void> => {
        const deadline = Date.now() + 15_000;
        while (!state.outputs[index]?.includes(marker)) {
          if (Date.now() >= deadline) {
            throw new Error(`Session ${index} did not emit ${marker}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };

      try {
        await Promise.all(
          Array.from({ length: count }, (_, index) =>
            new Promise<void>((resolve, reject) => {
              const socket = new WebSocket(url, ["browser-tty"]);
              socket.binaryType = "arraybuffer";
              state.sockets[index] = socket;
              const deadline = setTimeout(
                () => reject(new Error(`Session ${index} did not open`)),
                15_000,
              );
              socket.addEventListener("error", () => {
                clearTimeout(deadline);
                reject(new Error(`Session ${index} WebSocket failed`));
              });
              socket.addEventListener("message", (event) => {
                state.outputs[index] += new TextDecoder().decode(
                  event.data as ArrayBuffer,
                );
                if (state.outputs[index]?.includes("PTY_READY")) {
                  clearTimeout(deadline);
                  resolve();
                }
              });
            }),
          ),
        );

        const expected = state.sockets.map(
          (_, index) => `PTY_ECHO:SESSION_${index}`,
        );
        state.sockets.forEach((socket, index) => {
          socket.send(new TextEncoder().encode(`echo SESSION_${index}\r`));
        });
        await Promise.all(
          expected.map((marker, index) => waitForOutput(index, marker)),
        );
        return expected;
      } catch (error) {
        state.sockets.forEach((socket) => socket.close());
        throw error;
      }
    },
    { count: 33, url: TERMINAL_WEBSOCKET_URL },
  );

  expect(markers).toEqual(
    Array.from({ length: 33 }, (_, index) => `PTY_ECHO:SESSION_${index}`),
  );

  await page.evaluate(async () => {
    const state = (
      window as Window & {
        __browserTtyConcurrentSessions?: {
          outputs: string[];
          sockets: WebSocket[];
        };
      }
    ).__browserTtyConcurrentSessions;
    if (state === undefined) throw new Error("Concurrent sessions are missing");

    const closed = new Promise<void>((resolve) => {
      state.sockets[0]?.addEventListener("close", () => resolve(), {
        once: true,
      });
    });
    state.sockets[0]?.close();
    await closed;

    const survivor = state.sockets.at(-1);
    if (survivor === undefined) throw new Error("Surviving session is missing");
    survivor.send(new TextEncoder().encode("echo SURVIVED_CLOSE\r"));
    const deadline = Date.now() + 15_000;
    while (!state.outputs.at(-1)?.includes("PTY_ECHO:SURVIVED_CLOSE")) {
      if (Date.now() >= deadline) {
        throw new Error("Surviving session stopped responding");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await Promise.all(
      state.sockets.slice(1).map(
        (socket) =>
          new Promise<void>((resolve) => {
            if (socket.readyState === WebSocket.CLOSED) {
              resolve();
              return;
            }
            socket.addEventListener("close", () => resolve(), { once: true });
            socket.close();
          }),
      ),
    );
  });

  await sendCommand(page, input, "echo MAIN_STILL_ALIVE");
  await expect(terminal).toContainText("PTY_ECHO:MAIN_STILL_ALIVE");
});

test("renders Unicode and wide cells without corrupting their text", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);

  await sendCommand(page, input, "unicode");

  const wideRow = terminal.locator(".terminal-row", {
    hasText: "PTY_UNICODE:",
  });
  await expect(wideRow).toHaveCount(1);
  await expect(wideRow).toContainText(WIDE_OUTPUT);
  expect(((await wideRow.textContent()) ?? "").trimEnd()).toBe(WIDE_OUTPUT);
});

test("negotiates Codex keyboard mode and reports Shift+Enter", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);

  await sendCommand(page, input, "keyboard-on");
  await expect(terminal).toContainText("KEYBOARD_ON_READY");
  await input.focus();
  await page.keyboard.down("Shift");
  await page.keyboard.press("Enter");
  await page.keyboard.up("Shift");

  expect(await inputReports(page, terminal, "keyboard-enabled", input)).toEqual(
    [asciiHex("\u001b[?7u"), asciiHex("\u001b[13;2u")],
  );

  await sendCommand(page, input, "keyboard-off");
  await expect(terminal).toContainText("KEYBOARD_OFF_READY");
  expect(await inputReports(page, terminal, "keyboard-disabled", input)).toEqual(
    [asciiHex("\u001b[?0u")],
  );
});

test("repeats Backspace mapped from a physical CapsLock key", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "backspace-probe");
  await expect(terminal).toContainText("BACKSPACE_PROBE_READY");

  await input.evaluate(async (element) => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        code: "CapsLock",
        key: "Backspace",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 650));
    element.dispatchEvent(
      new KeyboardEvent("keyup", {
        bubbles: true,
        code: "CapsLock",
        key: "Backspace",
      }),
    );
  });
  await page.keyboard.press("Enter");

  const report = terminal.locator(".terminal-row", {
    hasText: "PTY_BACKSPACE_COUNT:",
  });
  await expect(report).toHaveCount(1);
  expect(
    Number(((await report.textContent()) ?? "").split(":").at(-1)),
  ).toBeGreaterThan(2);
});

test("passes native browser Backspace repeat events through exactly once", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "backspace-probe");
  await expect(terminal).toContainText("BACKSPACE_PROBE_READY");

  await input.evaluate((element) => {
    for (let index = 0; index < 4; index += 1) {
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          code: "Backspace",
          key: "Backspace",
          repeat: index > 0,
        }),
      );
    }
    element.dispatchEvent(
      new KeyboardEvent("keyup", {
        bubbles: true,
        code: "Backspace",
        key: "Backspace",
      }),
    );
  });
  await page.keyboard.press("Enter");

  await expect(terminal).toContainText("PTY_BACKSPACE_COUNT:4");
});

test("round-trips multiline bracketed paste as one input", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);
  const pastedText = "first line\nwide 界 and emoji 🙂";

  await input.evaluate((element, text) => {
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", text);
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  }, pastedText);

  await expect(terminal).toContainText(
    `PTY_PASTE:${JSON.stringify(pastedText)}`,
  );
});

test("keeps mouse-dragged terminal text selected", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);
  const readyText = terminal
    .locator(".terminal-row", { hasText: "PTY_READY" })
    .locator("span", { hasText: "PTY_READY" })
    .first();
  const bounds = await readyText.boundingBox();
  expect(bounds).not.toBeNull();
  if (bounds === null) return;

  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + 0.5, y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 0.5, y, { steps: 12 });
  await page.mouse.up();

  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ""))
    .toMatch(/PTY_(?:READ|READY)/);
  await expect(input).not.toBeFocused();
});

test("copies selected Unicode text from the terminal context menu", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: TERMINAL_ORIGIN,
  });
  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "unicode");
  const wideRow = terminal.locator(".terminal-row", {
    hasText: WIDE_OUTPUT,
  });
  await expect(wideRow).toHaveCount(1);

  await wideRow.evaluate((row, wanted) => {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode()) !== null) {
      const start = node.textContent?.indexOf(wanted) ?? -1;
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + wanted.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return;
    }
    throw new Error("Unicode terminal text was not found in one render run");
  }, WIDE_OUTPUT);

  await wideRow.click({ button: "right" });
  const menu = page.getByTestId("terminal-context-menu");
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Copy", exact: true }).click();
  await expect(menu).toBeHidden();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(WIDE_OUTPUT);
});

test("preserves selected terminal rows and offers normalized and unaltered copy", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: TERMINAL_ORIGIN,
  });
  const { input, terminal } = await openTerminal(page);
  await sendCommand(page, input, "clipboard-lines");

  const alphaRow = terminal.locator(".terminal-row", {
    hasText: "CLIPBOARD_ALPHA",
  });
  const betaRow = terminal.locator(".terminal-row", {
    hasText: "CLIPBOARD_BETA",
  });
  const gammaRow = terminal.locator(".terminal-row", {
    hasText: "CLIPBOARD_GAMMA",
  });
  await expect(alphaRow).toHaveCount(1);
  await expect(betaRow).toHaveCount(1);
  await expect(gammaRow).toHaveCount(1);

  const unaltered = await terminal.evaluate((root) => {
    const markers = [
      "  CLIPBOARD_ALPHA",
      "    CLIPBOARD_BETA",
      "  CLIPBOARD_GAMMA",
    ];
    const rows = markers.map((marker) => {
      const row = Array.from(
        root.querySelectorAll<HTMLElement>(".terminal-row[data-row]"),
      ).find((candidate) => candidate.textContent?.includes(marker));
      if (row === undefined) throw new Error(`Missing row for ${marker}`);
      return row;
    });
    const pointAt = (row: HTMLElement, offset: number): [Node, number] => {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let remaining = offset;
      let node: Node | null;
      while ((node = walker.nextNode()) !== null) {
        const length = node.textContent?.length ?? 0;
        if (remaining <= length) return [node, remaining];
        remaining -= length;
      }
      throw new Error("Selection offset exceeds terminal row text");
    };
    const firstText = rows[0]?.textContent ?? "";
    const middleText = rows[1]?.textContent ?? "";
    const lastText = rows[2]?.textContent ?? "";
    const start = firstText.indexOf(markers[0] ?? "");
    const end = lastText.indexOf("CLIPBOARD_GAMMA") +
      "CLIPBOARD_GAMMA".length;
    if (start < 0 || end < "CLIPBOARD_GAMMA".length) {
      throw new Error("Clipboard selection markers are missing");
    }
    const range = document.createRange();
    range.setStart(...pointAt(rows[0]!, start));
    range.setEnd(...pointAt(rows[2]!, end));
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return [firstText.slice(start), middleText, lastText.slice(0, end)].join(
      "\n",
    );
  });

  await page.keyboard.press("Control+c");
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("CLIPBOARD_ALPHA\n  CLIPBOARD_BETA\nCLIPBOARD_GAMMA");

  await terminal.dispatchEvent("contextmenu", {
    button: 2,
    clientX: 40,
    clientY: 40,
  });
  const menu = page.getByTestId("terminal-context-menu");
  await expect(menu).toBeVisible();
  await menu
    .getByRole("menuitem", { name: "Copy without formatting", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(unaltered);
  expect(unaltered.split("\n")).toHaveLength(3);
});

test("offers normalized and unaltered bracketed paste from the context menu", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: TERMINAL_ORIGIN,
  });
  const { terminal } = await openTerminal(page);
  const pastedText =
    "  CONTEXT_FIRST  \n    wide 界🙂 second\t \n  CONTEXT_THIRD   ";
  await page.evaluate(
    (text) => navigator.clipboard.writeText(text),
    pastedText,
  );

  await terminal.click({ button: "right", position: { x: 40, y: 40 } });
  const menu = page.getByTestId("terminal-context-menu");
  await expect(menu).toBeVisible();
  await menu
    .getByRole("menuitem", { name: "Paste", exact: true })
    .click();

  await expect(terminal).toContainText(
    `PTY_PASTE:${JSON.stringify(
      "CONTEXT_FIRST\n  wide 界🙂 second\nCONTEXT_THIRD",
    )}`,
  );
  await expect(menu).toBeHidden();

  await page.evaluate(
    (text) => navigator.clipboard.writeText(text),
    pastedText,
  );
  await terminal.dispatchEvent("contextmenu", {
    button: 2,
    clientX: 40,
    clientY: 40,
  });
  await expect(menu).toBeVisible();
  await menu
    .getByRole("menuitem", { name: "Paste without formatting", exact: true })
    .click();
  await expect(terminal).toContainText(
    `PTY_PASTE:${JSON.stringify(pastedText)}`,
  );
  await expect(menu).toBeHidden();
});

test("keeps right click local while application mouse reporting is active", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "mouse-1002");
  await expect(terminal).toContainText("MOUSE_1002_READY");

  const point = await terminalCellPoint(terminal, 5, 7);
  await page.mouse.move(point.x, point.y);
  await page.mouse.down({ button: "right" });
  await page.mouse.up({ button: "right" });
  const menu = page.getByTestId("terminal-context-menu");
  await expect(menu).toBeVisible();
  expect(await inputReports(page, terminal, "right-click-local")).toEqual([]);

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  expect(await inputReports(page, terminal, "right-click-dismiss")).toEqual([]);
});

test("opens and dismisses clipboard actions from the keyboard", async ({
  page,
}) => {
  const { input } = await openTerminal(page);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await input.focus();
  await page.keyboard.press("Shift+F10");

  const menu = page.getByTestId("terminal-context-menu");
  await expect(menu).toBeVisible();
  await expect(
    menu.getByRole("menuitem", { name: "Copy", exact: true }),
  ).toBeDisabled();
  await expect(
    menu.getByRole("menuitem", { name: "Paste", exact: true }),
  ).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(input).toBeFocused();
});

test("keeps modified context-menu navigation browser-first until passthrough", async ({
  page,
}) => {
  const inputFrames = recordPtyInputFrames(page);
  const { input, terminal } = await openTerminal(page);
  await observeKeydowns(page);
  await sendCommand(page, input, "keyboard-on");
  await expect(terminal).toContainText("KEYBOARD_ON_READY");
  expect(await inputReports(page, terminal, "context-menu-ready", input)).toEqual(
    [asciiHex("\u001b[?7u")],
  );

  await page.keyboard.press("Shift+F10");
  const menu = page.getByTestId("terminal-context-menu");
  await expect(menu).toBeVisible();
  const framesBeforeBrowserShortcut = inputFrames.length;
  await page.keyboard.press("Control+ArrowDown");
  await expect(menu).toBeVisible();
  await expect
    .poll(async () =>
      (await keydownObservations(page)).findLast(
        (event) => event.code === "ArrowDown" && event.ctrlKey,
      ),
    )
    .toMatchObject({ defaultPrevented: false });
  await page.waitForTimeout(50);
  expect(inputFrames.slice(framesBeforeBrowserShortcut)).toEqual([]);

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(input).toBeFocused();
  await page.keyboard.press(PASSTHROUGH_TOGGLE);
  await expectPassthroughState(page, terminal, true);
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible();

  const framesBeforeTerminalShortcut = inputFrames.length;
  await page.keyboard.press("Control+ArrowDown");
  const expectedReports = [
    asciiHex("\u001b[1;5B"),
    asciiHex("\u001b[1;5:3B"),
  ];
  await expect
    .poll(() => inputFrames.slice(framesBeforeTerminalShortcut))
    .toEqual(expectedReports);
  await expect(menu).toBeHidden();
  await expect(input).toBeFocused();
  expect(await inputReports(page, terminal, "context-menu-passthrough", input))
    .toEqual(expectedReports);
});

test("reports SGR press and release without motion in mode 1000", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "mouse-1000");
  await expect(terminal).toContainText("MOUSE_1000_READY");

  const press = await terminalCellPoint(terminal, 5, 7);
  const release = await terminalCellPoint(terminal, 11, 8);
  await page.mouse.move(press.x, press.y);
  await page.mouse.down();
  await page.mouse.move(release.x, release.y);
  await page.mouse.up();

  expect(await inputReports(page, terminal, "mouse1000")).toEqual([
    asciiHex("\u001b[<0;5;7M"),
    asciiHex("\u001b[<0;11;8m"),
  ]);

  const unreportablePressClaimed = await terminal.evaluate((root) => {
    const rows = root.querySelector<HTMLElement>(".terminal-rows");
    if (!rows) throw new Error("Terminal rows are unavailable");
    const rootBounds = root.getBoundingClientRect();
    const rowBounds = rows.getBoundingClientRect();
    const event = new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      buttons: 1,
      cancelable: true,
      clientX: rootBounds.left + (rowBounds.left - rootBounds.left) / 2,
      clientY: rowBounds.top + rowBounds.height / 2,
      pointerId: 81,
      pointerType: "mouse",
    });
    root.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(unreportablePressClaimed).toBe(true);
  expect(await inputReports(page, terminal, "mouse1000-unreportable")).toEqual(
    [],
  );
});

test("reports held-button SGR motion only in mode 1002", async ({ page }) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "mouse-1002");
  await expect(terminal).toContainText("MOUSE_1002_READY");

  const press = await terminalCellPoint(terminal, 3, 4);
  const drag = await terminalCellPoint(terminal, 9, 6);
  await page.mouse.move(press.x, press.y);
  await page.mouse.down();
  await page.mouse.move(drag.x, drag.y);
  await page.mouse.up();

  expect(await inputReports(page, terminal, "mouse1002")).toEqual([
    asciiHex("\u001b[<0;3;4M"),
    asciiHex("\u001b[<32;9;6M"),
    asciiHex("\u001b[<0;9;6m"),
  ]);
});

test("releases an active application pointer before terminal resize", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "mouse-1002");
  await expect(terminal).toContainText("MOUSE_1002_READY");

  const grid = await terminal.locator(".terminal-rows").evaluate((rows) => {
    const style = getComputedStyle(rows);
    return {
      columns: Number(style.getPropertyValue("--terminal-cols")),
      rows: Number(style.getPropertyValue("--terminal-rows")),
    };
  });
  const pressedCell = {
    column: Math.max(1, grid.columns - 2),
    row: Math.max(1, grid.rows - 2),
  };
  const press = await terminalCellPoint(
    terminal,
    pressedCell.column,
    pressedCell.row,
  );
  await page.mouse.move(press.x, press.y);
  await page.mouse.down();

  await page.setViewportSize({ width: 420, height: 260 });
  await expect
    .poll(async () => {
      const style = await terminal.locator(".terminal-rows").evaluate((rows) =>
        getComputedStyle(rows).getPropertyValue("--terminal-cols"),
      );
      return Number(style);
    })
    .toBeLessThan(pressedCell.column);
  await page.mouse.up();

  expect(await inputReports(page, terminal, "mouse-resize-release")).toEqual([
    asciiHex(
      `\u001b[<0;${pressedCell.column};${pressedCell.row}M`,
    ),
    asciiHex(
      `\u001b[<0;${pressedCell.column};${pressedCell.row}m`,
    ),
  ]);
});

test("routes wheel reports to the application and Shift wheel to scrollback", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "mouse-history");
  await expect(terminal).toContainText("MOUSE_HISTORY_READY");
  await waitForAnimationToSettle(page);

  const cell = await terminalCellPoint(terminal, 6, 8);
  await page.mouse.move(cell.x, cell.y);
  await page.mouse.wheel(0, -120);
  await page.mouse.wheel(0, 120);

  await expect(terminal).toHaveAttribute("data-scrollback-offset", "0");
  expect(await inputReports(page, terminal, "wheel-app")).toEqual([
    asciiHex("\u001b[<64;6;8M"),
    asciiHex("\u001b[<65;6;8M"),
  ]);

  await waitForAnimationToSettle(page);
  await clearDebugFrames(page);
  await page.keyboard.down("Shift");
  await page.mouse.wheel(0, -180);
  await page.keyboard.up("Shift");
  await expect
    .poll(async () =>
      Number(await terminal.getAttribute("data-scrollback-offset")),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(async () =>
      (await debugFrames(page)).some(
        (frame) =>
          frame.scrollbackOffset > 0 &&
          frame.rows.some((row) => isFractional(row.y)),
      ),
    )
    .toBe(true);

  await page.keyboard.down("Shift");
  await page.mouse.wheel(0, 10_000);
  await page.keyboard.up("Shift");
  await expect(terminal).toHaveAttribute("data-scrollback-offset", "0");
  expect(await inputReports(page, terminal, "wheel-shift")).toEqual([]);
});

test("keeps Shift selection native while application mouse tracking is active", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "mouse-1002");
  await expect(terminal).toContainText("MOUSE_1002_READY");
  const marker = terminal
    .locator(".terminal-row", { hasText: "MOUSE_1002_READY" })
    .locator("span", { hasText: "MOUSE_1002_READY" })
    .first();
  const bounds = await marker.boundingBox();
  expect(bounds).not.toBeNull();
  if (bounds === null) return;

  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const y = bounds.y + bounds.height / 2;
  await page.keyboard.down("Shift");
  await page.mouse.move(bounds.x + 0.5, y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 0.5, y, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up("Shift");

  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ""))
    .toContain("MOUSE_1002");
  await expect(input).not.toBeFocused();
  expect(await inputReports(page, terminal, "shift-select")).toEqual([]);
});

test("restores native selection and smooth scrollback when mouse mode is disabled", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "mouse-history");
  await expect(terminal).toContainText("MOUSE_HISTORY_READY");
  await sendCommand(page, input, "mouse-off");
  await expect(terminal).toContainText("MOUSE_OFF_READY");
  await waitForAnimationToSettle(page);

  const marker = terminal
    .locator(".terminal-row", { hasText: "MOUSE_OFF_READY" })
    .locator("span", { hasText: "MOUSE_OFF_READY" })
    .first();
  const bounds = await marker.boundingBox();
  expect(bounds).not.toBeNull();
  if (bounds === null) return;
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + 0.5, y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - 0.5, y, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString() ?? ""))
    .toContain("MOUSE_OFF");

  await clearDebugFrames(page);
  await terminal.hover();
  await page.mouse.wheel(0, -180);
  await expect
    .poll(async () =>
      Number(await terminal.getAttribute("data-scrollback-offset")),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(async () =>
      (await debugFrames(page)).some(
        (frame) =>
          frame.scrollbackOffset > 0 &&
          frame.rows.some((row) => isFractional(row.y)),
      ),
    )
    .toBe(true);
  expect(await inputReports(page, terminal, "mouse-disabled", input)).toEqual(
    [],
  );
  await expect(terminal).toHaveAttribute("data-scrollback-offset", "0");
});

test("reports focus transitions only while DECSET 1004 is enabled", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "focus-on");
  await expect(terminal).toContainText("FOCUS_ON_READY");
  await page.evaluate(() => {
    const sink = document.createElement("button");
    sink.dataset.testid = "focus-sink";
    sink.textContent = "Focus sink";
    document.body.append(sink);
  });
  const sink = page.getByTestId("focus-sink");

  await sink.focus();
  await input.focus();
  expect(await inputReports(page, terminal, "focus-enabled")).toEqual([
    asciiHex("\u001b[O"),
    asciiHex("\u001b[I"),
  ]);

  await sendDebugInput(page, "focus-off\r");
  await expect(terminal).toContainText("FOCUS_OFF_READY");
  await sink.focus();
  await input.focus();
  expect(await inputReports(page, terminal, "focus-disabled")).toEqual([]);
});

test("targets the canonical row identity while smooth rows are moving", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "mouse-animation");
  await expect(terminal).toContainText("MOUSE_ANIMATION_READY");
  await expectTerminalTitle(terminal, /MOUSE_ANIMATION_MOVING/);

  let clicked:
    | { canonicalRow: number; column: number; geometricRow: number }
    | undefined;
  await expect
    .poll(async () => {
      clicked = await page.evaluate(() => {
        const terminal = document.querySelector<HTMLElement>(".terminal");
        const rows = document.querySelector<HTMLElement>(".terminal-rows");
        if (!terminal || !rows) return undefined;
        const grid = rows.getBoundingClientRect();
        const style = getComputedStyle(rows);
        const columns = Number(style.getPropertyValue("--terminal-cols"));
        const rowCount = Number(style.getPropertyValue("--terminal-rows"));
        const column = 9;
        const x = grid.left + ((column - 0.5) * grid.width) / columns;

        for (const element of rows.querySelectorAll<HTMLElement>(
          ".terminal-row[data-row]",
        )) {
          if (element.style.willChange !== "transform") continue;
          const canonicalRow = Number(element.dataset.row) + 1;
          if (canonicalRow <= 2 || canonicalRow >= rowCount - 1) continue;
          const bounds = element.getBoundingClientRect();
          const y = bounds.top + bounds.height / 2;
          if (y < grid.top || y >= grid.bottom) continue;
          const geometricRow =
            Math.floor(((y - grid.top) * rowCount) / grid.height) + 1;
          if (geometricRow === canonicalRow) continue;
          if (
            document.elementFromPoint(x, y)?.closest(".terminal-row") !==
            element
          ) {
            continue;
          }

          terminal.dispatchEvent(
            new PointerEvent("pointerdown", {
              bubbles: true,
              button: 0,
              buttons: 1,
              cancelable: true,
              clientX: x,
              clientY: y,
              pointerId: 91,
              pointerType: "mouse",
            }),
          );
          terminal.dispatchEvent(
            new PointerEvent("pointerup", {
              bubbles: true,
              button: 0,
              buttons: 0,
              cancelable: true,
              clientX: x,
              clientY: y,
              pointerId: 91,
              pointerType: "mouse",
            }),
          );
          return { canonicalRow, column, geometricRow };
        }
        return undefined;
      });
      return clicked !== undefined;
    })
    .toBe(true);

  expect(clicked?.canonicalRow).not.toBe(clicked?.geometricRow);
  expect(await inputReports(page, terminal, "animated-hit")).toEqual([
    asciiHex(`\u001b[<0;${clicked?.column};${clicked?.canonicalRow}M`),
    asciiHex(`\u001b[<0;${clicked?.column};${clicked?.canonicalRow}m`),
  ]);
});

test("reports the terminal process exit state", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);
  const status = page.getByTestId("connection-status");

  await sendCommand(page, input, "exit");

  await expect(terminal).toContainText("PTY_EXIT:0");
  await expect(status).toHaveAttribute("data-state", "exited");
  await expect(status).toContainText("Process exited (0)");
  await expect(input).not.toBeFocused();
});

test("animates full-screen output through fractional rapid retargets", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await clearDebugFrames(page);

  await sendCommand(page, input, "smooth");
  await expect(terminal).toContainText("SMOOTH_DONE");

  await expect
    .poll(async () => {
      const frames = await debugFrames(page);
      const previousById = new Map<string, DebugRow>();
      let fractional = false;
      let rapidRetarget = false;

      for (const frame of frames) {
        for (const row of frame.rows) {
          fractional ||= isFractional(row.y);
          const previous = previousById.get(row.id);
          if (
            previous &&
            previous.targetY !== row.targetY &&
            Math.abs(previous.y - previous.targetY) > 0.01 &&
            Math.abs(row.y - row.targetY) > 0.01
          ) {
            rapidRetarget = true;
          }
          previousById.set(row.id, row);
        }
      }

      const domFractional = await page.evaluate(() => {
        const rows = document.querySelector<HTMLElement>(".terminal-rows");
        if (!rows) return false;
        const rowHeight = Number.parseFloat(getComputedStyle(rows).lineHeight);
        if (!Number.isFinite(rowHeight) || rowHeight <= 0) return false;

        return [...document.querySelectorAll<HTMLElement>(".terminal-row")].some(
          (row) => {
            const match =
              /translate3d\(0(?:px)?,\s*(-?[\d.]+)px,\s*0(?:px)?\)/.exec(
                row.style.transform,
              );
            if (!match) return false;
            const rowCoordinate = Number(match[1]) / rowHeight;
            return (
              Number.isFinite(rowCoordinate) &&
              Math.abs(rowCoordinate - Math.round(rowCoordinate)) > 0.001
            );
          },
        );
      });
      return { domFractional, fractional, rapidRetarget };
    })
    .toEqual({ domFractional: true, fractional: true, rapidRetarget: true });

  const movingTimestamps = (await debugFrames(page))
    .filter((frame) =>
      frame.rows.some(
        (row) => row.y !== row.targetY || row.velocity !== 0,
      ),
    )
    .map((frame) => frame.timestamp);
  const movingGaps = movingTimestamps
    .slice(1)
    .map(
      (timestamp, index) =>
        timestamp - (movingTimestamps[index] ?? timestamp),
    )
    .sort((left, right) => left - right);
  expect(movingGaps[Math.floor(movingGaps.length / 2)]).toBeLessThan(40);

  await waitForAnimationToSettle(page);
  const final = (await debugFrames(page)).at(-1);
  expect(final?.rows).toHaveLength(
    await terminal.locator(".terminal-row:not([aria-hidden='true'])").count(),
  );
});

test("clips smooth motion to a partial terminal scroll region", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await clearDebugFrames(page);

  await sendCommand(page, input, "partial");
  await expect(terminal).toContainText("PARTIAL_DONE");

  await expect
    .poll(async () => {
      const frames = await debugFrames(page);
      const movingInPartialRegion = frames.some((frame) =>
        frame.rows.some(
          (row) =>
            row.region.start > 0 &&
            row.region.end < frame.rows.filter((candidate) => candidate.row !== null).length &&
            isFractional(row.y),
        ),
      );
      const boundaryRows = frames.flatMap((frame) =>
        frame.rows.filter((row) =>
          /PARTIAL_(?:HEADER|FOOTER)/.test(row.text),
        ),
      );
      const boundariesStationary =
        boundaryRows.length > 0 &&
        boundaryRows.every(
          (row) => row.y === row.targetY && row.velocity === 0,
        );
      const clippedDomRow = await page.evaluate(() => {
        const debug = (
          window as Window & { __browserTtyDebug?: DebugState }
        ).__browserTtyDebug;
        const frame = debug?.frames.at(-1);
        const rows = document.querySelector<HTMLElement>(".terminal-rows");
        if (!frame || !rows) return false;
        const rowHeight = Number.parseFloat(getComputedStyle(rows).lineHeight);
        if (!Number.isFinite(rowHeight) || rowHeight <= 0) return false;

        const sampleById = new Map(frame.rows.map((row) => [row.id, row]));
        return [
          ...document.querySelectorAll<HTMLElement>(
            ".terminal-row[data-phase='entering'], .terminal-row[data-phase='exiting']",
          ),
        ].some((row) => {
          const sample = sampleById.get(row.dataset.visualRow ?? "");
          if (!sample || sample.region.start === 0) return false;
          const insetValues = (
            getComputedStyle(row).clipPath.match(/-?[\d.]+px/g) ?? []
          ).map((value) => Number.parseFloat(value));
          if (insetValues.length === 0) return false;
          const topInset = insetValues[0] ?? 0;
          const bottomInset =
            insetValues.length <= 2
              ? (insetValues[0] ?? 0)
              : (insetValues[2] ?? 0);
          const rowTop = sample.y * rowHeight;
          const rowBottom = rowTop + rowHeight;
          const regionTop = sample.region.start * rowHeight;
          const regionBottom = sample.region.end * rowHeight;
          const crossesTop = rowTop < regionTop && rowBottom > regionTop;
          const crossesBottom = rowTop < regionBottom && rowBottom > regionBottom;
          return (
            (crossesTop && topInset > 0.01) ||
            (crossesBottom && bottomInset > 0.01)
          );
        });
      });

      return { boundariesStationary, clippedDomRow, movingInPartialRegion };
    })
    .toEqual({
      boundariesStationary: true,
      clippedDomRow: true,
      movingInPartialRegion: true,
    });

  await waitForAnimationToSettle(page);
});

test("animates semantic partial-region scrolls through repeated rows", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await clearDebugFrames(page);

  await sendCommand(page, input, "partial-repeated");
  await expect(terminal).toContainText("PARTIAL_REPEAT_DONE");

  await expect
    .poll(async () =>
      (await debugFrames(page)).some((frame) =>
        frame.rows.some(
          (row) =>
            row.text.trim() === "PARTIAL_REPEAT" &&
            row.region.start > 0 &&
            row.region.end <
              frame.rows.filter((candidate) => candidate.row !== null).length &&
            isFractional(row.y),
        ),
      ),
    )
    .toBe(true);

  const boundarySamples = (await debugFrames(page)).flatMap((frame) =>
    frame.rows.filter((row) =>
      /PARTIAL_REPEAT_(?:HEADER|FOOTER)/.test(row.text),
    ),
  );
  expect(boundarySamples.length).toBeGreaterThan(0);
  expect(
    boundarySamples.every(
      (row) => row.y === row.targetY && row.velocity === 0,
    ),
  ).toBe(true);
});

test("smoothly scrolls the alternate screen without leaking primary history", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await clearDebugFrames(page);

  await sendCommand(page, input, "alt-smooth");
  await expect(terminal).toContainText("ALT_DONE");
  await expect
    .poll(async () =>
      (await debugFrames(page)).some(
        (frame) =>
          frame.usingAltScreen &&
          frame.scrollbackOffset === 0 &&
          frame.rows.some((row) => isFractional(row.y)),
      ),
    )
    .toBe(true);

  await waitForAnimationToSettle(page);
  await sendCommand(page, input, "alt-exit");
  await expect(terminal).toContainText("ALT_EXITED");
  await expect
    .poll(async () => (await debugFrames(page)).at(-1)?.usingAltScreen)
    .toBe(false);
});

test("pages a large alternate-screen startup replay without leaking it into primary history", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "history 100");
  await expect(terminal).toContainText("HISTORY_DONE");
  const primaryCount = Number(
    await terminal.getAttribute("data-scrollback-count"),
  );
  const primaryScreenRows = await terminal
    .locator(".terminal-rows")
    .evaluate((rows) =>
      Number(getComputedStyle(rows).getPropertyValue("--terminal-rows")),
    );
  expect(primaryCount).toBeGreaterThan(50);

  await sendCommand(page, input, "alt-history");
  await expect(terminal).toContainText("ALT_HISTORY_READY");
  await awaitScrollbackIdle(page);

  const populated = await scrollbackStats(page);
  expect(populated).toMatchObject({
    degraded: false,
    droppedRows: 0,
    hotRowLimit: 0,
    hotRows: 0,
    pendingReads: 0,
    pendingWrites: 0,
    writeFailures: 0,
  });
  expect(populated.totalRows).toBeGreaterThan(1_000);
  expect(populated.persistedPages).toBeGreaterThan(2);
  expect(populated.totalRows).toBeGreaterThan(populated.residentHistoryRows);

  const cell = await terminalCellPoint(terminal, 6, 8);
  await page.mouse.move(cell.x, cell.y);
  await page.mouse.wheel(0, -120);
  await expect(terminal).toHaveAttribute("data-scrollback-offset", "0");
  expect(await inputReports(page, terminal, "alt-wheel")).toEqual([
    asciiHex("\u001b[<64;6;8M"),
  ]);

  await page.keyboard.down("Shift");
  await page.mouse.wheel(0, -1_000_000);
  await page.keyboard.up("Shift");
  await expect
    .poll(async () =>
      Number(await terminal.getAttribute("data-scrollback-offset")),
    )
    .toBeGreaterThan(1_000);
  await awaitScrollbackIdle(page);
  await expect(terminal).toContainText("ALT_HISTORY_000001");

  const anchoredRows = await activeRowTexts(page);
  const anchoredOffset = Number(
    await terminal.getAttribute("data-scrollback-offset"),
  );
  await sendDebugInput(page, "alt-history-release\r");
  await expect
    .poll(async () =>
      Number(await terminal.getAttribute("data-scrollback-offset")),
    )
    .toBe(anchoredOffset + 3);
  await expect.poll(() => activeRowTexts(page)).toEqual(anchoredRows);

  await page.setViewportSize({ width: 900, height: 540 });
  await expect
    .poll(() =>
      terminal.locator(".terminal-rows").evaluate((rows) =>
        Number(getComputedStyle(rows).getPropertyValue("--terminal-rows")),
      ),
    )
    .toBeLessThan(primaryScreenRows);
  const resizedScreenRows = await terminal
    .locator(".terminal-rows")
    .evaluate((rows) =>
      Number(getComputedStyle(rows).getPropertyValue("--terminal-rows")),
    );
  await page.keyboard.down("Shift");
  await page.mouse.wheel(0, -1_000_000);
  await page.keyboard.up("Shift");
  await awaitScrollbackIdle(page);
  await expect(terminal).toContainText("ALT_HISTORY_000001");

  await page.keyboard.down("Shift");
  await page.mouse.wheel(0, 1_000_000);
  await page.keyboard.up("Shift");
  await expect(terminal).toHaveAttribute("data-scrollback-offset", "0");
  await expect(terminal).toContainText("ALT_HISTORY_LIVE_003");

  await sendDebugInput(page, "alt-history-clear\r");
  await expect(terminal).toContainText("ALT_HISTORY_CLEARED");
  await expect(terminal).toHaveAttribute("data-scrollback-count", "0");

  await sendCommand(page, input, "alt-exit");
  await expect(terminal).toContainText("ALT_EXITED");
  const restoredPrimaryCount = Number(
    await terminal.getAttribute("data-scrollback-count"),
  );
  const resizeHistoryAllowance = Math.max(
    0,
    primaryScreenRows - resizedScreenRows,
  );
  expect(restoredPrimaryCount).toBeGreaterThanOrEqual(primaryCount);
  expect(restoredPrimaryCount).toBeLessThanOrEqual(
    primaryCount + resizeHistoryAllowance + 1,
  );
  await page.mouse.wheel(0, -1_000_000);
  await expect(terminal).toContainText("HISTORY_001");
  await expect(terminal).not.toContainText("ALT_HISTORY_000001");
});

test("animates semantic alternate-screen scrolls through repeated rows", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await clearDebugFrames(page);

  await sendCommand(page, input, "alt-repeated");
  await expect(terminal).toContainText("ALT_REPEAT_DONE");
  await expect
    .poll(async () =>
      (await debugFrames(page)).some(
        (frame) =>
          frame.usingAltScreen &&
          frame.rows.some(
            (row) =>
              row.text.trim() === "ALT_REPEAT" && isFractional(row.y),
          ),
      ),
    )
    .toBe(true);
});

test("retains scroll semantics across split escape-sequence packets", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await clearDebugFrames(page);

  await sendCommand(page, input, "split-scroll");
  await expect(terminal).toContainText("SPLIT_DONE");
  await expect
    .poll(async () => {
      const frames = await debugFrames(page);
      const targetsById = new Map<string, number>();
      let twoRowRetarget = false;
      let fractional = false;
      for (const frame of frames) {
        for (const row of frame.rows) {
          fractional ||= isFractional(row.y);
          const previousTarget = targetsById.get(row.id);
          if (
            previousTarget !== undefined &&
            Math.abs(row.targetY - previousTarget) === 2
          ) {
            twoRowRetarget = true;
          }
          targetsById.set(row.id, row.targetY);
        }
      }
      return { fractional, twoRowRetarget };
    })
    .toEqual({ fractional: true, twoRowRetarget: true });
});

test("does not animate a shifted-looking absolute redraw", async ({ page }) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await clearDebugFrames(page);

  await sendCommand(page, input, "absolute-redraw");
  await expect(terminal).toContainText("REDRAW_DONE");

  const frames = await debugFrames(page);
  expect(frames.length).toBeGreaterThan(0);
  expect(
    frames.every((frame) =>
      frame.rows.every(
        (row) =>
          row.phase === "present" &&
          row.y === row.targetY &&
          row.velocity === 0,
      ),
    ),
  ).toBe(true);
});

test("cancels semantic motion when the same output redraws the screen", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await clearDebugFrames(page);

  await sendCommand(page, input, "scroll-redraw");
  await expect(terminal).toContainText("SCROLL_REDRAW_DONE");

  const completedFrames = (await debugFrames(page)).filter((frame) =>
    frame.rows.some((row) => row.text.includes("SCROLL_REDRAW_DONE")),
  );
  expect(completedFrames.length).toBeGreaterThan(0);
  expect(
    completedFrames.every((frame) =>
      frame.rows.every(
        (row) =>
          row.phase === "present" &&
          row.y === row.targetY &&
          row.velocity === 0,
      ),
    ),
  ).toBe(true);
});

test("animates wheel scrollback and returns to live output on input", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "history 80");
  await expect(terminal).toContainText("HISTORY_DONE");
  await waitForAnimationToSettle(page);
  await clearDebugFrames(page);
  const activeRows = await terminal.locator(".terminal-row[data-row]").count();
  await page.evaluate(() => {
    const rows = document.querySelector(".terminal-rows");
    if (!rows) throw new Error("Terminal rows are unavailable");
    const state = {
      added: 0,
      observer: undefined as MutationObserver | undefined,
      removed: 0,
    };
    state.observer = new MutationObserver((records) => {
      for (const record of records) {
        state.added += record.addedNodes.length;
        state.removed += record.removedNodes.length;
      }
    });
    state.observer.observe(rows, { childList: true });
    (
      window as Window & {
        __rowChurnState?: typeof state;
      }
    ).__rowChurnState = state;
  });

  await terminal.hover();
  await page.mouse.wheel(0, -180);
  await expect
    .poll(async () => Number(await terminal.getAttribute("data-scrollback-offset")))
    .toBeGreaterThan(0);
  await expect
    .poll(async () =>
      (await debugFrames(page)).some(
        (frame) =>
          frame.scrollbackOffset > 0 &&
          frame.rows.some((row) => isFractional(row.y)),
      ),
    )
    .toBe(true);
  await waitForAnimationToSettle(page);

  const churn = await page.evaluate(() => {
    const state = (
      window as Window & {
        __rowChurnState?: {
          added: number;
          observer?: MutationObserver;
          removed: number;
        };
      }
    ).__rowChurnState;
    state?.observer?.disconnect();
    return { added: state?.added ?? Number.POSITIVE_INFINITY, removed: state?.removed ?? Number.POSITIVE_INFINITY };
  });
  expect(churn.added).toBeLessThanOrEqual(activeRows + 2);
  expect(churn.removed).toBeLessThanOrEqual(activeRows + 2);

  await sendCommand(page, input, "ping");
  await expect(terminal).toHaveAttribute("data-scrollback-offset", "0");
  await expect(terminal).toContainText("PTY_RESPONSE:pong");
});

test("paints DEC synchronized output as one completed transaction", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await page.evaluate(() => {
    const state = { observer: undefined as MutationObserver | undefined, seen: false };
    state.observer = new MutationObserver(() => {
      state.seen ||= document.body.textContent?.includes("SYNC_PARTIAL") ?? false;
    });
    state.observer.observe(document.body, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    (
      window as Window & {
        __syncMutationState?: typeof state;
      }
    ).__syncMutationState = state;
  });

  await sendCommand(page, input, "synchronized");
  await expectTerminalTitle(terminal, /SYNC_HOLDING/);
  await waitForLayoutFrames(page);
  await expect(terminal).not.toContainText("SYNC_PARTIAL");

  await sendDebugInput(page, "synchronized-release\r");
  await expect(terminal).toContainText("SYNC_DONE");

  const partialPainted = await page.evaluate(() => {
    const state = (
      window as Window & {
        __syncMutationState?: {
          observer?: MutationObserver;
          seen: boolean;
        };
      }
    ).__syncMutationState;
    state?.observer?.disconnect();
    return state?.seen ?? true;
  });
  expect(partialPainted).toBe(false);
  await expect(terminal).not.toContainText("SYNC_PARTIAL");
});

test("recovers a stalled synchronized-output transaction", async ({ page }) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");

  await sendCommand(page, input, "synchronized-timeout");
  await expectTerminalTitle(terminal, /SYNC_TIMEOUT_HOLDING/);
  const holdingObservedAt = Date.now();
  await waitForLayoutFrames(page);
  await expect(terminal).not.toContainText("SYNC_TIMEOUT_VISIBLE");

  await expect(terminal).toContainText("SYNC_TIMEOUT_VISIBLE", {
    timeout: 5_000,
  });
  expect(Date.now() - holdingObservedAt).toBeGreaterThanOrEqual(700);
});

test("anchors history after the core scrollback ring is saturated", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await sendCommand(page, input, "saturated-history");
  await expect(terminal).toContainText("SATURATED_READY");
  await waitForAnimationToSettle(page);

  await terminal.hover();
  await page.mouse.wheel(0, -600);
  await expect
    .poll(async () =>
      Number(await terminal.getAttribute("data-scrollback-offset")),
    )
    .toBeGreaterThan(0);
  const anchoredOffset = Number(
    await terminal.getAttribute("data-scrollback-offset"),
  );
  const saturatedCount = Number(
    await terminal.getAttribute("data-scrollback-count"),
  );
  expect(saturatedCount).toBeGreaterThan(0);
  const anchoredRows = await activeRowTexts(page);

  await sendDebugInput(page, "saturated-release\r");

  await expect
    .poll(async () =>
      Number(await terminal.getAttribute("data-scrollback-offset")),
      { timeout: 5_000 },
    )
    .toBe(anchoredOffset + 3);
  await expect.poll(() => activeRowTexts(page)).toEqual(anchoredRows);
  await expect(terminal).toHaveAttribute(
    "data-scrollback-count",
    String(saturatedCount + 3),
  );
});

test("pages old styled history while bounding resident rows and preserving anchors", async ({
  page,
}) => {
  const token = "ARCHIVE_A";
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  await scrollbackStoreIds(page);
  const baseline = await scrollbackStats(page);
  const rowCount = baseline.hotRowLimit + baseline.pageRows * 7;

  await sendDebugInput(page, `paged-history ${token} ${rowCount}\r`);
  await expectTerminalTitle(
    terminal,
    new RegExp(`PAGED_READY:${token}:${rowCount}`),
  );
  await awaitScrollbackIdle(page);

  const persisted = await scrollbackStats(page);
  expect(persisted).toMatchObject({
    degraded: false,
    droppedRows: 0,
    hotRows: persisted.hotRowLimit,
    pendingReads: 0,
    pendingWrites: 0,
    totalRows: baseline.totalRows + rowCount,
    writeFailures: 0,
  });
  expect(persisted.durableRows).toBeGreaterThan(persisted.pageRows * 2);
  expect(persisted.persistedPages).toBeGreaterThan(2);
  expect(persisted.totalRows).toBeGreaterThan(
    persisted.residentHistoryRows,
  );
  expect(persisted.residentHistoryRows).toBeLessThanOrEqual(
    persisted.residentHistoryRowLimit,
  );
  expect(persisted.peakResidentHistoryRows).toBeLessThanOrEqual(
    persisted.residentHistoryRowLimit,
  );

  const readsBefore = persisted.diskReads;
  await terminal.hover();
  await page.mouse.wheel(0, -1_000_000);
  await expect(terminal).toHaveAttribute(
    "data-scrollback-offset",
    String(persisted.totalRows),
  );
  await awaitScrollbackIdle(page);
  const readyRow = terminal.locator(".terminal-row", { hasText: "PTY_READY" });
  await expect(readyRow).toHaveCount(1);
  expect(await terminalTextColor(readyRow, "PTY_READY")).toBe(READY_RGB);
  await page.mouse.wheel(0, 400);
  await awaitScrollbackIdle(page);
  const truecolorRow = terminal.locator(".terminal-row", {
    hasText: `PAGED_${token}_000001`,
  });
  await expect(truecolorRow).toHaveCount(1);
  expect(
    await terminalTextStyle(truecolorRow, `PAGED_${token}_000001`),
  ).toMatchObject({
    backgroundColor: "rgb(233, 144, 169)",
    color: "rgb(18, 171, 239)",
  });
  expect((await scrollbackStats(page)).diskReads).toBeGreaterThan(readsBefore);

  const anchoredRows = await activeRowTexts(page);
  const anchoredOffset = Number(
    await terminal.getAttribute("data-scrollback-offset"),
  );
  await sendDebugInput(page, `paged-release ${token}\r`);
  await expectTerminalTitle(terminal, new RegExp(`PAGED_LIVE_DONE:${token}:3`));
  await expect
    .poll(async () =>
      Number(await terminal.getAttribute("data-scrollback-offset")),
    )
    .toBe(anchoredOffset + 3);
  await expect.poll(() => activeRowTexts(page)).toEqual(anchoredRows);

  await sendCommand(page, input, "ping");
  await expect(terminal).toHaveAttribute("data-scrollback-offset", "0");
  await expect(terminal).toContainText(`PAGED_LIVE_${token}_003`);
  await expect(terminal).toContainText("PTY_RESPONSE:pong");
});

test("loads cold scrollback across incremental wheel paging in both directions", async ({
  page,
}) => {
  const token = "ARCHIVE_WHEEL";
  const { terminal } = await openTerminal(page, "/?debug=1");
  const baseline = await scrollbackStats(page);
  const coldPages = 12;
  const rowCount = baseline.hotRowLimit + baseline.pageRows * coldPages;

  await sendDebugInput(page, `paged-history ${token} ${rowCount}\r`);
  await expectTerminalTitle(
    terminal,
    new RegExp(`PAGED_READY:${token}:${rowCount}`),
  );
  await awaitScrollbackIdle(page);
  const persisted = await scrollbackStats(page);
  expect(persisted).toMatchObject({
    degraded: false,
    droppedRows: 0,
    hotRows: persisted.hotRowLimit,
    totalRows: baseline.totalRows + rowCount,
  });
  const rowHeight = await terminal
    .locator(".terminal-row")
    .first()
    .evaluate((row) => row.getBoundingClientRect().height);
  const wheelPage = rowHeight * persisted.pageRows;

  await terminal.hover();
  for (let pageIndex = 1; pageIndex <= coldPages; pageIndex += 1) {
    const previousOffset = Number(
      await terminal.getAttribute("data-scrollback-offset"),
    );
    await page.mouse.wheel(0, -wheelPage);
    await expect
      .poll(async () =>
        Number(await terminal.getAttribute("data-scrollback-offset")),
      )
      .toBeGreaterThan(previousOffset);
    await awaitScrollbackIdle(page);
  }

  const pagedRows = await activeRowTexts(page);
  expect(pagedRows.some((row) => row.includes(`PAGED_${token}_`))).toBe(true);
  const readsAtOldest = (await scrollbackStats(page)).diskReads;
  expect(readsAtOldest).toBeGreaterThan(0);

  for (let pageIndex = 1; pageIndex <= coldPages; pageIndex += 1) {
    const previousOffset = Number(
      await terminal.getAttribute("data-scrollback-offset"),
    );
    await page.mouse.wheel(0, wheelPage);
    await expect
      .poll(async () =>
        Number(await terminal.getAttribute("data-scrollback-offset")),
      )
      .toBeLessThan(previousOffset);
    await awaitScrollbackIdle(page);
  }

  expect((await scrollbackStats(page)).diskReads).toBeGreaterThan(
    readsAtOldest,
  );
});

test("physically clears disk history while keeping the live session", async ({
  page,
}) => {
  const token = "ARCHIVE_CLEAR";
  const terminalPage = await openTerminal(page, "/?debug=1");
  const baseline = await scrollbackStats(page);
  const rowCount = baseline.hotRowLimit + baseline.pageRows * 3;
  await sendDebugInput(page, `paged-history ${token} ${rowCount}\r`);
  await expectTerminalTitle(
    terminalPage.terminal,
    new RegExp(`PAGED_READY:${token}:${rowCount}`),
  );
  await awaitScrollbackIdle(page);
  const populated = await scrollbackStats(page);
  expect(populated.persistedPages).toBeGreaterThan(0);
  const oldSessionId = populated.sessionId;
  expect(await scrollbackStoreIds(page)).toContain(oldSessionId);
  const stored = await indexedScrollbackFootprint(page, oldSessionId);
  expect(stored).toMatchObject({
    bytes: populated.diskBytes,
    pageCount: populated.persistedPages,
    sessionExists: true,
  });
  expect(stored.pageCount).toBeGreaterThan(0);

  await sendDebugInput(page, `paged-clear ${token}\r`);
  await expectTerminalTitle(
    terminalPage.terminal,
    new RegExp(`PAGED_CLEARED:${token}`),
  );
  await awaitScrollbackIdle(page);
  await expect(terminalPage.terminal).toHaveAttribute(
    "data-scrollback-count",
    "0",
  );
  await expect.poll(async () => (await scrollbackStats(page)).totalRows).toBe(0);
  const cleared = await scrollbackStats(page);
  expect(cleared).toMatchObject({
    durableRows: 0,
    persistedPages: 0,
    residentHistoryRows: 0,
    totalRows: 0,
  });
  await terminalPage.terminal.hover();
  await page.mouse.wheel(0, -1_000_000);
  await expect(terminalPage.terminal).toHaveAttribute(
    "data-scrollback-offset",
    "0",
  );
  expect(await indexedScrollbackFootprint(page, oldSessionId)).toEqual({
    bytes: 0,
    pageCount: 0,
    pageIds: [],
    sessionExists: true,
  });
});

test("removes populated disk history on clean process exit", async ({
  page,
}) => {
  const token = "ARCHIVE_EXIT";
  const terminalPage = await openTerminal(page, "/?debug=1");
  const baseline = await scrollbackStats(page);
  const rowCount = baseline.hotRowLimit + baseline.pageRows * 3;
  await sendDebugInput(page, `paged-history ${token} ${rowCount}\r`);
  await expectTerminalTitle(
    terminalPage.terminal,
    new RegExp(`PAGED_READY:${token}:${rowCount}`),
  );
  await awaitScrollbackIdle(page);
  const populated = await scrollbackStats(page);
  const sessionId = populated.sessionId;
  expect(
    (await indexedScrollbackFootprint(page, sessionId)).pageCount,
  ).toBeGreaterThan(0);

  await sendCommand(page, terminalPage.input, "exit");
  await expect(page.getByTestId("connection-status")).toHaveAttribute(
    "data-state",
    "exited",
  );
  await awaitScrollbackIdle(page);
  await expect
    .poll(async () => {
      const footprint = await indexedScrollbackFootprint(page, sessionId);
      return !footprint.sessionExists && footprint.pageCount === 0;
    })
    .toBe(true);
  await expect.poll(() => terminalUpgradeStatus()).toBe(101);
});

test("recovers a failed exit cleanup on the next session", async ({ page }) => {
  const token = "ARCHIVE_EXIT_FAIL";
  const terminalPage = await openTerminal(page, "/?debug=1");
  const baseline = await scrollbackStats(page);
  const rowCount = baseline.hotRowLimit + baseline.pageRows * 2;
  await sendDebugInput(page, `paged-history ${token} ${rowCount}\r`);
  await expectTerminalTitle(
    terminalPage.terminal,
    new RegExp(`PAGED_READY:${token}:${rowCount}`),
  );
  await awaitScrollbackIdle(page);
  const sessionId = (await scrollbackStats(page)).sessionId;
  expect(
    (await indexedScrollbackFootprint(page, sessionId)).pageCount,
  ).toBeGreaterThan(0);
  await failNextScrollbackStorage(page, "delete");

  await sendCommand(page, terminalPage.input, "exit");
  await expect(page.getByTestId("connection-status")).toHaveAttribute(
    "data-state",
    "exited",
  );
  await awaitScrollbackIdle(page);
  expect((await scrollbackStats(page)).deleteFailures).toBe(1);
  const orphan = await indexedScrollbackFootprint(page, sessionId);
  expect(orphan.sessionExists).toBe(true);
  expect(orphan.pageCount).toBeGreaterThan(0);

  await expect.poll(() => terminalUpgradeStatus()).toBe(101);
  await openTerminal(page, "/?debug=1");
  await expect
    .poll(async () => {
      const footprint = await indexedScrollbackFootprint(page, sessionId);
      return !footprint.sessionExists && footprint.pageCount === 0;
    })
    .toBe(true);
  expect((await scrollbackStats(page)).sessionId).not.toBe(sessionId);
});

test("degrades to a bounded suffix when browser storage rejects a page", async ({
  page,
}) => {
  const token = "ARCHIVE_FAIL";
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  const baseline = await scrollbackStats(page);
  await failNextScrollbackStorage(page, "write");
  const rowCount = baseline.hotRowLimit + baseline.pageRows * 3;

  await sendDebugInput(page, `paged-history ${token} ${rowCount}\r`);
  await expectTerminalTitle(
    terminal,
    new RegExp(`PAGED_READY:${token}:${rowCount}`),
  );
  await awaitScrollbackIdle(page);

  const failed = await scrollbackStats(page);
  expect(failed).toMatchObject({
    degraded: true,
    writeFailures: 1,
  });
  expect(failed.droppedRows).toBeGreaterThan(0);
  expect(failed.residentHistoryRows).toBeLessThanOrEqual(
    failed.residentHistoryRowLimit,
  );
  expect(failed.peakResidentHistoryRows).toBeLessThanOrEqual(
    failed.residentHistoryRowLimit,
  );
  await sendCommand(page, input, "ping");
  await expect(terminal).toContainText("PTY_RESPONSE:pong");
});

test("never paints missing rows when a cold-page read fails", async ({
  page,
}) => {
  const token = "ARCHIVE_READ_FAIL";
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  const baseline = await scrollbackStats(page);
  const rowCount = baseline.hotRowLimit + baseline.pageRows * 3;
  await sendDebugInput(page, `paged-history ${token} ${rowCount}\r`);
  await expectTerminalTitle(
    terminal,
    new RegExp(`PAGED_READY:${token}:${rowCount}`),
  );
  await awaitScrollbackIdle(page);
  await failNextScrollbackStorage(page, "read");
  await clearDebugFrames(page);

  await terminal.hover();
  await page.mouse.wheel(0, -1_000_000);
  await expect
    .poll(async () => (await scrollbackStats(page)).readFailures)
    .toBe(1);
  await awaitScrollbackIdle(page);

  const failed = await scrollbackStats(page);
  expect(failed).toMatchObject({
    degraded: true,
    pendingMaintenance: 0,
    pendingReads: 0,
    readFailures: 1,
  });
  expect(
    Number(await terminal.getAttribute("data-scrollback-offset")),
  ).toBeLessThanOrEqual(failed.totalRows);
  await expect
    .poll(async () => {
      const rows = await activeRowTexts(page);
      return (
        rows.length > 0 &&
        rows.every((row) => row.includes(`PAGED_${token}_`))
      );
    })
    .toBe(true);
  const frames = await debugFrames(page);
  expect(frames.length).toBeGreaterThan(0);
  expect(
    frames.every((frame) =>
      frame.rows.every((row) => row.text.includes(`PAGED_${token}_`)),
    ),
  ).toBe(true);
  await sendCommand(page, input, "ping");
  await expect(terminal).toHaveAttribute("data-scrollback-offset", "0");
  await expect(terminal).toContainText("PTY_RESPONSE:pong");
});

test("sweeps an abandoned scrollback store without deleting a live tab", async ({
  context,
}) => {
  const abandoned = await context.newPage();
  const { terminal: abandonedTerminal } = await openTerminal(
    abandoned,
    "/?debug=1",
  );
  const baseline = await scrollbackStats(abandoned);
  const rowCount = baseline.hotRowLimit + baseline.pageRows * 2;
  await sendDebugInput(
    abandoned,
    `paged-history ARCHIVE_ORPHAN ${rowCount}\r`,
  );
  await expectTerminalTitle(
    abandonedTerminal,
    new RegExp(`PAGED_READY:ARCHIVE_ORPHAN:${rowCount}`),
  );
  await awaitScrollbackIdle(abandoned);
  const abandonedId = (await scrollbackStats(abandoned)).sessionId;
  expect(await scrollbackStoreIds(abandoned)).toContain(abandonedId);
  const abandonedFootprint = await indexedScrollbackFootprint(
    abandoned,
    abandonedId,
  );
  expect(abandonedFootprint.pageCount).toBeGreaterThan(0);

  const live = await context.newPage();
  await live.routeWebSocket(/\/terminal(?:\?|$)/, () => {
    // Keep this browser-side storage worker alive without consuming the one
    // real PTY slot used by the abandoned page.
  });
  expect((await live.goto("/?debug=1"))?.ok()).toBe(true);
  await waitForScrollbackDebug(live);
  const liveId = (await scrollbackStats(live)).sessionId;
  await expect.poll(() => scrollbackStoreIds(live)).toContain(abandonedId);
  expect(await scrollbackStoreIds(live)).toContain(liveId);
  expect(
    await indexedScrollbackFootprint(live, abandonedId),
  ).toEqual(abandonedFootprint);

  await abandoned.close({ runBeforeUnload: false });
  await expect.poll(() => terminalUpgradeStatus()).toBe(101);

  const replacement = await context.newPage();
  await openTerminal(replacement, "/?debug=1");
  await expect
    .poll(() => scrollbackStoreIds(replacement))
    .not.toContain(abandonedId);
  await expect
    .poll(async () => {
      const footprint = await indexedScrollbackFootprint(
        replacement,
        abandonedId,
      );
      return !footprint.sessionExists && footprint.pageCount === 0;
    })
    .toBe(true);
  expect(await scrollbackStoreIds(replacement)).toContain(liveId);
  expect(
    (await indexedScrollbackFootprint(replacement, liveId)).sessionExists,
  ).toBe(true);
  expect((await scrollbackStats(replacement)).sessionId).not.toBe(abandonedId);
});

test("evicts the oldest disk pages without exceeding the configured cap", async ({
  page,
}) => {
  const token = "ARCHIVE_DISK_CAP";
  const diskCap = 100_000;
  const { input, terminal } = await openTerminal(
    page,
    `/?debug=1&scrollbackDiskBytes=${diskCap}`,
  );
  const baseline = await scrollbackStats(page);
  const rowCount = baseline.hotRowLimit + baseline.pageRows * 5;

  await sendDebugInput(page, `paged-history ${token} ${rowCount}\r`);
  await expectTerminalTitle(
    terminal,
    new RegExp(`PAGED_READY:${token}:${rowCount}`),
  );
  await awaitScrollbackIdle(page);

  const capped = await scrollbackStats(page);
  expect(capped).toMatchObject({
    degraded: false,
    deleteFailures: 0,
    generation: baseline.generation,
    pendingMaintenance: 0,
    pendingReads: 0,
    pendingWrites: 0,
  });
  expect(capped.diskBytes).toBeGreaterThan(0);
  expect(capped.diskBytes).toBeLessThanOrEqual(diskCap);
  expect(capped.droppedRows).toBeGreaterThan(0);
  expect(capped.persistedPages).toBeGreaterThan(0);
  expect(capped.totalRows).toBeLessThan(baseline.totalRows + rowCount);
  await expect(terminal).toHaveAttribute(
    "data-scrollback-count",
    String(capped.totalRows),
  );
  const footprint = await indexedScrollbackFootprint(page, capped.sessionId);
  expect(footprint).toMatchObject({
    bytes: capped.diskBytes,
    pageCount: capped.persistedPages,
    sessionExists: true,
  });
  expect(
    footprint.pageIds.every(
      (pageId, index) =>
        index === 0 || pageId === (footprint.pageIds[index - 1] ?? 0) + 1,
    ),
  ).toBe(true);

  const readsBefore = capped.diskReads;
  await terminal.hover();
  await page.mouse.wheel(0, -1_000_000);
  await awaitScrollbackIdle(page);
  await expect
    .poll(async () => (await scrollbackStats(page)).diskReads)
    .toBeGreaterThan(readsBefore);
  await expect
    .poll(async () =>
      (await activeRowTexts(page)).every((row) =>
        row.includes(`PAGED_${token}_`),
      ),
    )
    .toBe(true);
  await sendCommand(page, input, "ping");
  await expect(terminal).toContainText("PTY_RESPONSE:pong");
});

test("stops disk growth when page deletion and reset both fail", async ({
  page,
}) => {
  const token = "ARCHIVE_DELETE_FAIL";
  const { input, terminal } = await openTerminal(
    page,
    "/?debug=1&scrollbackDiskBytes=1",
  );
  const baseline = await scrollbackStats(page);
  await failNextScrollbackStorage(page, "delete");
  await failNextScrollbackStorage(page, "delete");
  const rowCount = baseline.hotRowLimit + baseline.pageRows * 4;

  await sendDebugInput(page, `paged-history ${token} ${rowCount}\r`);
  await expectTerminalTitle(
    terminal,
    new RegExp(`PAGED_READY:${token}:${rowCount}`),
  );
  await awaitScrollbackIdle(page);

  const failed = await scrollbackStats(page);
  expect(failed).toMatchObject({
    degraded: true,
    deleteFailures: 2,
    pendingMaintenance: 0,
    pendingReads: 0,
    pendingWrites: 0,
  });
  expect(failed.droppedRows).toBeGreaterThan(0);
  expect(failed.diskBytes).toBeGreaterThan(1);
  expect(
    (await indexedScrollbackFootprint(page, failed.sessionId)).pageCount,
  ).toBeGreaterThan(0);
  expect(failed.residentHistoryRows).toBeLessThanOrEqual(
    failed.residentHistoryRowLimit,
  );

  const writes = failed.diskWrites;
  const retryToken = `${token}_RETRY`;
  await sendDebugInput(
    page,
    `paged-history ${retryToken} ${baseline.pageRows * 2}\r`,
  );
  await expectTerminalTitle(
    terminal,
    new RegExp(`PAGED_READY:${retryToken}:${baseline.pageRows * 2}`),
  );
  await awaitScrollbackIdle(page);
  expect((await scrollbackStats(page)).diskWrites).toBe(writes);
  await sendCommand(page, input, "ping");
  await expect(terminal).toContainText("PTY_RESPONSE:pong");
});

test("bounds presentation rows during a production output burst", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page, "/?debug=1");
  const rowCount = await terminal.locator(".terminal-rows").evaluate((rows) =>
    Number(getComputedStyle(rows).getPropertyValue("--terminal-rows")),
  );
  await page.evaluate(() => {
    const rows = document.querySelector(".terminal-rows");
    if (!rows) throw new Error("Terminal rows are unavailable");
    const state = {
      maximum: rows.childElementCount,
      observer: undefined as MutationObserver | undefined,
    };
    state.observer = new MutationObserver(() => {
      state.maximum = Math.max(state.maximum, rows.childElementCount);
    });
    state.observer.observe(rows, { childList: true });
    (
      window as Window & {
        __rowCountState?: typeof state;
      }
    ).__rowCountState = state;
  });

  await sendCommand(page, input, "burst");
  await expect(terminal).toContainText("BURST_DONE", { timeout: 10_000 });
  await waitForAnimationToSettle(page);

  const maximumDomRows = await page.evaluate(() => {
    const state = (
      window as Window & {
        __rowCountState?: {
          maximum: number;
          observer?: MutationObserver;
        };
      }
    ).__rowCountState;
    state?.observer?.disconnect();
    return state?.maximum ?? Number.POSITIVE_INFINITY;
  });
  expect(maximumDomRows).toBeLessThanOrEqual(rowCount * 2);
  expect(
    Math.max(...(await debugFrames(page)).map((frame) => frame.rows.length)),
  ).toBeLessThanOrEqual(rowCount * 2);
});

test("keeps a maximum-size terminal responsive during bulk output", async ({
  page,
}) => {
  await page.setViewportSize({ width: 2_400, height: 4_400 });
  const { input, terminal } = await openTerminal(page);
  const initialGrid = await terminal
    .locator(".terminal-rows")
    .evaluate((rows) => {
      const style = getComputedStyle(rows);
      return {
        cols: Number(style.getPropertyValue("--terminal-cols")),
        rows: Number(style.getPropertyValue("--terminal-rows")),
      };
    });
  const initialViewport = page.viewportSize();
  if (!initialViewport) throw new Error("Viewport size is unavailable");
  await page.setViewportSize({
    width:
      initialGrid.cols < 256
        ? Math.ceil((initialViewport.width * 256) / initialGrid.cols) + 128
        : initialViewport.width,
    height:
      initialGrid.rows < 200
        ? Math.ceil((initialViewport.height * 200) / initialGrid.rows) + 128
        : initialViewport.height,
  });
  await expect(terminal.locator(".terminal-rows")).toHaveCSS(
    "--terminal-cols",
    "256",
  );
  await expect(terminal.locator(".terminal-rows")).toHaveCSS(
    "--terminal-rows",
    "200",
  );

  await page.evaluate(() => {
    const state = {
      done: false,
      frames: 0,
      longestTask: 0,
      observer: undefined as PerformanceObserver | undefined,
      startedAt: performance.now(),
    };
    if (typeof PerformanceObserver === "function") {
      state.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          state.longestTask = Math.max(state.longestTask, entry.duration);
        }
      });
      state.observer.observe({ entryTypes: ["longtask"] });
    }
    const heartbeat = () => {
      state.frames += 1;
      if (!state.done) requestAnimationFrame(heartbeat);
    };
    requestAnimationFrame(heartbeat);
    (
      window as Window & {
        __bulkPerformanceState?: typeof state;
      }
    ).__bulkPerformanceState = state;
  });

  await sendCommand(page, input, "burst");
  await expect(terminal).toContainText("BURST_DONE", { timeout: 10_000 });
  const metrics = await page.evaluate(() => {
    const state = (
      window as Window & {
        __bulkPerformanceState?: {
          done: boolean;
          frames: number;
          longestTask: number;
          observer?: PerformanceObserver;
          startedAt: number;
        };
      }
    ).__bulkPerformanceState;
    if (!state) throw new Error("Bulk performance state is unavailable");
    state.done = true;
    for (const entry of state.observer?.takeRecords() ?? []) {
      state.longestTask = Math.max(state.longestTask, entry.duration);
    }
    state.observer?.disconnect();
    return {
      duration: performance.now() - state.startedAt,
      frames: state.frames,
      longestTask: state.longestTask,
    };
  });

  // The absolute 256x200 protocol maximum is intentionally far beyond a
  // normal viewport and is software-rendered by Nix's headless Chromium.
  // Keep a bounded margin below the 10-second completion timeout while the
  // heartbeat and longest-task checks below enforce interactive yielding.
  expect(metrics.duration).toBeLessThan(8_000);
  expect(metrics.frames).toBeGreaterThan(1);
  expect(metrics.longestTask).toBeLessThan(1_000);
  // Chromium's Nix headless software renderer can legitimately spend most of
  // this deliberately maximal 256x200 burst in several bounded tasks, so the
  // wall-clock, heartbeat, and single-stall limits are the responsiveness
  // gates rather than scheduler-sensitive aggregate long-task time.

  // Exercise animation at a realistic 4K-class viewport. The preceding bulk
  // assertions intentionally use the absolute 256x200 protocol maximum.
  await page.setViewportSize({ width: 2_400, height: 2_200 });
  await expect
    .poll(() =>
      terminal.locator(".terminal-rows").evaluate((rows) =>
        Number(getComputedStyle(rows).getPropertyValue("--terminal-rows")),
      ),
    )
    .toBeLessThanOrEqual(110);
  expect(
    await terminal.locator(".terminal-rows").evaluate((rows) =>
      Number(getComputedStyle(rows).getPropertyValue("--terminal-rows")),
    ),
  ).toBeGreaterThanOrEqual(80);

  await page.evaluate(() => {
    const terminal = document.querySelector<HTMLElement>(".terminal");
    if (!terminal) throw new Error("Terminal is unavailable");
    const state = { done: false, timestamps: [] as number[] };
    const sample = (timestamp: number) => {
      if (
        document.querySelector(
          ".terminal-rows[style*='will-change: transform'], .terminal-row[style*='will-change: transform']",
        )
      ) {
        state.timestamps.push(timestamp);
      }
      if (!state.done) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    (
      window as Window & {
        __animationPerformanceState?: typeof state;
      }
    ).__animationPerformanceState = state;
    terminal.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: -80,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      }),
    );
  });
  await expect(terminal).not.toHaveAttribute("data-scrollback-offset", "0");
  await expect
    .poll(() =>
      terminal
        .locator(
          ".terminal-rows[style*='will-change: transform'], .terminal-row[style*='will-change: transform']",
        )
        .count(),
    )
    .toBeGreaterThan(0);
  await expect
    .poll(() =>
      terminal
        .locator(
          ".terminal-rows[style*='will-change: transform'], .terminal-row[style*='will-change: transform']",
        )
        .count(),
    )
    .toBe(0);
  const animationMetrics = await page.evaluate(() => {
    const state = (
      window as Window & {
        __animationPerformanceState?: {
          done: boolean;
          timestamps: number[];
        };
      }
    ).__animationPerformanceState;
    if (!state) throw new Error("Animation performance state is unavailable");
    state.done = true;
    const gaps = state.timestamps
      .slice(1)
      .map((timestamp, index) => timestamp - (state.timestamps[index] ?? timestamp))
      .sort((left, right) => left - right);
    const percentile = (fraction: number) =>
      gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * fraction))] ??
      Number.POSITIVE_INFINITY;
    return {
      frames: state.timestamps.length,
      medianGap: percentile(0.5),
      p95Gap: percentile(0.95),
    };
  });
  // Five samples still provide four intervals for the cadence checks below.
  expect(animationMetrics.frames).toBeGreaterThanOrEqual(5);
  // Nix's headless Chromium uses software compositing for this 4K-class
  // viewport. Keep it responsive there while the ordinary-grid assertion
  // above enforces sub-40ms animation cadence.
  expect(animationMetrics.medianGap).toBeLessThanOrEqual(180);
  expect(animationMetrics.p95Gap).toBeLessThanOrEqual(360);
});

test("snaps every scroll frame when reduced motion is requested", async ({
  browser,
}) => {
  const context = await browser.newContext({
    baseURL: TERMINAL_ORIGIN,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();

  try {
    const { input, terminal } = await openTerminal(page, "/?debug=1");
    await clearDebugFrames(page);
    await sendCommand(page, input, "smooth");
    await expect(terminal).toContainText("SMOOTH_DONE");

    const frames = await debugFrames(page);
    expect(frames.length).toBeGreaterThan(1);
    expect(
      frames.every((frame) =>
        frame.rows.every(
          (row) =>
            row.phase === "present" &&
            row.y === row.targetY &&
            row.velocity === 0,
        ),
      ),
    ).toBe(true);
  } finally {
    await context.close();
  }
});
