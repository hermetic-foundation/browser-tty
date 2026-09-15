import { randomUUID } from "node:crypto";
import { access, readFile, stat } from "node:fs/promises";
import { expect, type Locator, type Page, test } from "@playwright/test";
import WebSocket, { type RawData } from "ws";

const TERMINAL_PORT = process.env.BROWSER_TTY_E2E_PORT;
if (TERMINAL_PORT === undefined) throw new Error("E2E port is unavailable");
const TERMINAL_ORIGIN = `http://127.0.0.1:${TERMINAL_PORT}`;
const TERMINAL_WEBSOCKET_URL =
  `ws://127.0.0.1:${TERMINAL_PORT}/terminal?cols=80&rows=24`;
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

async function openTerminal(page: Page): Promise<{
  input: Locator;
  terminal: Locator;
}> {
  const response = await page.goto("/");
  expect(response?.ok()).toBe(true);
  const terminal = page.getByTestId("terminal");
  const input = page.getByTestId("terminal-input");
  await expect(page.getByTestId("connection-status")).toContainText(/connected/i);
  await expect(terminal).toContainText("PTY_READY");
  return { input, terminal };
}

async function openRawTerminalSocket(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(TERMINAL_WEBSOCKET_URL, ["browser-tty"], {
      headers: { Host: `127.0.0.1:${TERMINAL_PORT}`, Origin: TERMINAL_ORIGIN },
    });
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function waitForSocketControl(
  socket: WebSocket,
  type: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error(`Timed out waiting for ${type}`));
    }, 5_000);
    const onMessage = (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      const value = JSON.parse(data.toString()) as Record<string, unknown>;
      if (value.type !== type) return;
      clearTimeout(deadline);
      socket.off("message", onMessage);
      resolve(value);
    };
    socket.on("message", onMessage);
  });
}

test("pastes a real clipboard PNG as an exact private session file", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: TERMINAL_ORIGIN,
  });
  const { terminal } = await openTerminal(page);
  await page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (value) => value.charCodeAt(0));
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) }),
    ]);
  }, PNG_BASE64);
  const clipboardPng = Buffer.from(
    await page.evaluate(async () => {
      const item = (await navigator.clipboard.read())[0];
      if (item === undefined) throw new Error("Clipboard image is unavailable");
      const bytes = new Uint8Array(
        await (await item.getType("image/png")).arrayBuffer(),
      );
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary);
    }),
    "base64",
  );

  await terminal.click({ button: "right", position: { x: 40, y: 40 } });
  await page
    .getByTestId("terminal-context-menu")
    .getByRole("menuitem", { name: "Paste", exact: true })
    .click();
  await expect(terminal).toContainText("PTY_PASTE:");
  const path = /PTY_PASTE:"'([^']+\.png)'"/.exec(
    (await terminal.textContent()) ?? "",
  )?.[1];
  expect(path).toBeDefined();
  if (path === undefined) return;
  expect(await readFile(path)).toEqual(clipboardPng);
  expect((await stat(path)).mode & 0o777).toBe(0o600);

  await page.close();
  test.setTimeout(45_000);
  // Closing a browser page retains clipboard files for the reconnect window.
  expect(await readFile(path)).toEqual(clipboardPng);
  await expect
    .poll(async () => access(path).then(() => false, () => true), { timeout: 35_000 })
    .toBe(true);
});

test("orders clipboard text before image paths in one bracketed paste", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: TERMINAL_ORIGIN,
  });
  const { input, terminal } = await openTerminal(page);
  await page.evaluate(async ({ image, text }) => {
    const bytes = Uint8Array.from(atob(image), (value) => value.charCodeAt(0));
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "image/png": new Blob([bytes], { type: "image/png" }),
      }),
    ]);
  }, { image: PNG_BASE64, text: "clipboard caption" });

  await input.focus();
  await page.keyboard.press("Control+v");
  await expect(terminal).toContainText(/PTY_PASTE:"clipboard caption '.*\.png'"/);
});

test("removes pasted images when the PTY process exits", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);
  await input.evaluate((element, base64) => {
    const bytes = Uint8Array.from(atob(base64), (value) => value.charCodeAt(0));
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([bytes], "process.png", { type: "image/png" }));
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  }, PNG_BASE64);

  await expect(terminal).toContainText("PTY_PASTE:");
  const path = /PTY_PASTE:"'([^']+\.png)'"/.exec(
    (await terminal.textContent()) ?? "",
  )?.[1];
  expect(path).toBeDefined();
  if (path === undefined) return;
  await access(path);

  await input.focus();
  await page.keyboard.type("exit");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("connection-status")).toContainText("Exited");
  await expect
    .poll(async () => access(path).then(() => false, () => true))
    .toBe(true);
});

test("rejects oversized clipboard images without sending a path", async ({ page }) => {
  const { input, terminal } = await openTerminal(page);
  await input.evaluate((element) => {
    const clipboard = new DataTransfer();
    clipboard.items.add(
      new File([new Uint8Array(8 * 1024 * 1024 + 1)], "large.png", {
        type: "image/png",
      }),
    );
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  });

  await expect(page.getByTestId("paste-status")).toContainText("at most 8 MiB");
  await expect(terminal).not.toContainText("clipboard-");
});

test("keeps clipboard uploads isolated between terminal sessions", async () => {
  const [owner, other] = await Promise.all([
    openRawTerminalSocket(),
    openRawTerminalSocket(),
  ]);
  try {
    const requestId = randomUUID();
    const accepted = waitForSocketControl(owner, "image-upload-accepted");
    owner.send(
      JSON.stringify({
        type: "image-upload-start",
        requestId,
        mimeType: "image/png",
        bytes: 4,
      }),
    );
    await accepted;

    const rejected = waitForSocketControl(other, "image-upload-error");
    other.send(
      JSON.stringify({
        type: "image-upload-chunk",
        requestId,
        offset: 0,
        data: "AQIDBA==",
      }),
    );
    await expect(rejected).resolves.toMatchObject({
      requestId,
      code: "unknown-upload",
    });
    owner.send(JSON.stringify({ type: "image-upload-cancel", requestId }));
  } finally {
    owner.send(Buffer.from("exit\r"), { binary: true });
    other.send(Buffer.from("exit\r"), { binary: true });
  }
});
