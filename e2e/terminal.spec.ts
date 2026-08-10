import { expect, type Locator, type Page, test } from "@playwright/test";
import WebSocket from "ws";

const READY_RGB = "rgb(135, 215, 135)";
const TERMINAL_ORIGIN = "http://127.0.0.1:4173";
const TERMINAL_WEBSOCKET_URL =
  "ws://127.0.0.1:4173/terminal?cols=80&rows=24";
const WIDE_OUTPUT = "PTY_UNICODE:A界B🙂C café";

interface TerminalPage {
  input: Locator;
  terminal: Locator;
}

async function openTerminal(page: Page): Promise<TerminalPage> {
  const response = await page.goto("/");
  expect(response?.ok()).toBe(true);

  const terminal = page.getByTestId("terminal");
  const input = page.getByTestId("terminal-input");

  await expect(page.getByTestId("connection-status")).toContainText(
    /connected/i,
  );
  await expect(terminal).toContainText("PTY_READY");

  return { input, terminal };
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
  host = "127.0.0.1:4173",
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

test("routes keyboard input through the websocket and PTY", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);

  await sendCommand(page, input, "ping");

  await expect(terminal).toContainText("PTY_RESPONSE:pong");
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

test("enforces one session and releases capacity after disconnect", async ({
  page,
}) => {
  await openTerminal(page);

  await expect(terminalUpgradeStatus()).resolves.toBe(503);
  await page.close();

  await expect
    .poll(() => terminalUpgradeStatus(), {
      intervals: [25, 50, 100, 200],
      timeout: 5_000,
    })
    .toBe(101);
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

test("reports the terminal process exit state", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);
  const status = page.getByTestId("connection-status");

  await sendCommand(page, input, "exit");

  await expect(terminal).toContainText("PTY_EXIT:0");
  await expect(status).toHaveAttribute("data-state", "exited");
  await expect(status).toContainText("Process exited (0)");
});
