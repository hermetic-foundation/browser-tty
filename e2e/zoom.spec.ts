import { chromium, expect, test, type Worker } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { windowUrl } from "../shared/window-url.js";
import { spawn } from "node:child_process";
import { createServer } from "node:net";

test("explicit origin policy keeps its legacy URL without allowing window aliases", async ({ page, request }) => {
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const isolated = windowUrl(origin);
  const root = await mkdtemp(join(tmpdir(), "browser-tty-zoom-policy-"));
  const packaged = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND;
  const child = spawn(packaged ?? process.execPath, packaged ? [] : ["dist/server/index.js"], {
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(port),
      XDG_CONFIG_HOME: root, XDG_CONFIG_DIRS: root,
      BROWSER_TTY_ALLOWED_ORIGINS: JSON.stringify([origin]),
      BROWSER_TTY_WORKER_LAUNCHER: "", BROWSER_TTY_COMMAND: process.execPath,
      BROWSER_TTY_ARGS: JSON.stringify([resolve("e2e/fixtures/terminal-fixture.mjs")]) },
    stdio: "ignore",
  });
  try {
    await expect.poll(async () => (await request.get(`${origin}/healthz`).catch(() => undefined))?.status()).toBe(200);
    await page.goto(isolated);
    await expect(page).toHaveURL(origin + "/");
    await expect(page.getByTestId("connection-status")).toContainText(/connected/i);
    const denied = await request.get(`${origin}/api/v2/appearance/catalog`, {
      headers: { Host: new URL(isolated).host, Origin: new URL(isolated).origin },
    });
    expect(denied.status()).toBe(403);
  } finally {
    await page.close();
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
    await rm(root, { recursive: true, force: true });
  }
});

async function nativeZoom(worker: Worker, url: string, factor?: number): Promise<number> {
  return worker.evaluate(async ({ url, factor }) => {
    const api = (globalThis as unknown as { chrome: { tabs: {
      query(query: object): Promise<{ id: number; url: string }[]>;
      setZoom(id: number, factor: number): Promise<void>;
      getZoom(id: number): Promise<number>;
    } } }).chrome.tabs;
    const tab = (await api.query({})).find((tab) => tab.url === url);
    if (!tab) throw new Error("Zoom test tab not found");
    if (factor !== undefined) await api.setZoom(tab.id, factor);
    return api.getZoom(tab.id);
  }, { url, factor });
}

test("native zoom is isolated between window hosts and survives reload", async ({ baseURL }) => {
  const profile = await mkdtemp(join(tmpdir(), "browser-tty-zoom-"));
  const extension = resolve("e2e/fixtures/zoom-extension");
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    headless: true,
    args: ["--no-sandbox", `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const first = await context.newPage();
    const second = await context.newPage();
    const legacy = await context.newPage();
    const legacySibling = await context.newPage();
    const addresses = [windowUrl(baseURL!), windowUrl(baseURL!), baseURL! + "/?zoom=legacy", baseURL! + "/?zoom=sibling"];
    const pages = [first, second, legacy, legacySibling];
    for (const [index, page] of pages.entries()) {
      await page.goto(addresses[index]!);
      await expect(page.getByTestId("connection-status")).toContainText(/connected/i);
    }
    expect(new URL(first.url()).hostname).not.toBe(new URL(second.url()).hostname);
    const baseline = await second.evaluate(() => devicePixelRatio);
    // Control: reproduce the original problem on two legacy 127.0.0.1 tabs.
    await nativeZoom(worker, legacy.url(), 1.5);
    await expect.poll(() => nativeZoom(worker, legacySibling.url())).toBeCloseTo(1.5);
    await expect.poll(() => nativeZoom(worker, first.url())).toBeCloseTo(1);
    await nativeZoom(worker, first.url(), 1.25);
    await expect.poll(() => first.evaluate(() => devicePixelRatio)).toBeCloseTo(baseline * 1.25);
    expect(await nativeZoom(worker, second.url())).toBeCloseTo(1);
    expect(await second.evaluate(() => devicePixelRatio)).toBeCloseTo(baseline);
    await nativeZoom(worker, second.url(), 0.8);
    expect(await nativeZoom(worker, first.url())).toBeCloseTo(1.25);
    await first.reload();
    await expect.poll(() => nativeZoom(worker, first.url())).toBeCloseTo(1.25);
    expect(await nativeZoom(worker, second.url())).toBeCloseTo(0.8);
    await nativeZoom(worker, first.url(), 1);
    expect(await nativeZoom(worker, second.url())).toBeCloseTo(0.8);
    expect(await nativeZoom(worker, legacy.url())).toBeCloseTo(1.5);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});
