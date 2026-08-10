import { expect, type Locator, type Page, test } from "@playwright/test";

const READY_RGB = "rgb(135, 215, 135)";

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

function lastDimensions(text: string, marker: "DIMENSIONS" | "RESIZE") {
  const matches = [
    ...text.matchAll(new RegExp(`PTY_${marker}:(\\d+)x(\\d+)`, "g")),
  ];
  const match = matches.at(-1);

  return match
    ? { columns: Number(match[1]), rows: Number(match[2]) }
    : undefined;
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
