import { expect, type Page, test } from "@playwright/test";

const resumeSession = process.env.BROWSER_TTY_CODEX_RESUME_SESSION;
const minimumRows = Number(
  process.env.BROWSER_TTY_CODEX_RESUME_MIN_ROWS ?? "500",
);

interface ResumeScrollbackStats {
  diskReads: number;
  droppedRows: number;
  hotRows: number;
  pendingReads: number;
  pendingWrites: number;
  persistedPages: number;
  totalRows: number;
  writeFailures: number;
}

interface ResumeDebugApi {
  awaitScrollbackIdle(): Promise<void>;
  scrollbackStats(): ResumeScrollbackStats;
}

async function scrollbackStats(page: Page): Promise<ResumeScrollbackStats> {
  return page.evaluate(() => {
    const debug = (
      window as Window & { __browserTtyDebug?: ResumeDebugApi }
    ).__browserTtyDebug;
    if (debug === undefined) {
      throw new Error("Terminal debug instrumentation is unavailable");
    }
    return debug.scrollbackStats();
  });
}

async function awaitScrollbackIdle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const debug = (
      window as Window & { __browserTtyDebug?: ResumeDebugApi }
    ).__browserTtyDebug;
    if (debug === undefined) {
      throw new Error("Terminal debug instrumentation is unavailable");
    }
    await debug.awaitScrollbackIdle();
  });
}

test.skip(
  resumeSession === undefined,
  "set BROWSER_TTY_CODEX_RESUME_SESSION for the real Codex resume probe",
);

test("pages a long-lived Codex resume without sending session input", async ({
  page,
}) => {
  expect(Number.isSafeInteger(minimumRows) && minimumRows > 0).toBe(true);
  const response = await page.goto("/?debug=1");
  expect(response?.ok()).toBe(true);

  const terminal = page.getByTestId("terminal");
  await expect(page.getByTestId("connection-status")).toContainText(
    /connected/i,
  );
  await expect
    .poll(async () => (await scrollbackStats(page)).totalRows, {
      timeout: 30_000,
    })
    .toBeGreaterThanOrEqual(minimumRows);
  await awaitScrollbackIdle(page);

  const populated = await scrollbackStats(page);
  expect(populated).toMatchObject({
    droppedRows: 0,
    pendingReads: 0,
    pendingWrites: 0,
    writeFailures: 0,
  });
  expect(populated.persistedPages).toBeGreaterThan(0);
  expect(populated.totalRows).toBeGreaterThan(populated.hotRows);

  await terminal.hover();
  await page.keyboard.down("Shift");
  await page.mouse.wheel(0, -1_000_000);
  await page.keyboard.up("Shift");
  await expect
    .poll(async () =>
      Number(await terminal.getAttribute("data-scrollback-offset")),
    )
    .toBeGreaterThanOrEqual(minimumRows);
  await awaitScrollbackIdle(page);
  const paged = await scrollbackStats(page);
  expect(paged.diskReads).toBeGreaterThan(populated.diskReads);
  expect(paged).toMatchObject({
    droppedRows: 0,
    pendingReads: 0,
    pendingWrites: 0,
    writeFailures: 0,
  });
});
