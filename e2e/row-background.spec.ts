import { expect, type Locator, type Page, test } from "@playwright/test";

interface DebugRow {
  phase: "entering" | "present" | "exiting";
  targetY: number;
  velocity: number;
  y: number;
}

interface DebugState {
  clear(): void;
  frames: { rows: DebugRow[] }[];
}

async function openTerminal(page: Page): Promise<{
  input: Locator;
  terminal: Locator;
}> {
  const response = await page.goto("/?debug=1");
  expect(response?.ok()).toBe(true);
  const terminal = page.getByTestId("terminal");
  const input = page.getByTestId("terminal-input");
  await expect(page.getByTestId("connection-status")).toContainText(/connected/i);
  await expect(terminal).toContainText("PTY_READY");
  return { input, terminal };
}

function debugFrames(page: Page): Promise<{ rows: DebugRow[] }[]> {
  return page.evaluate(() => {
    const debug = (window as Window & { __browserTtyDebug?: DebugState })
      .__browserTtyDebug;
    if (debug === undefined) throw new Error("Debug frames are unavailable");
    return debug.frames;
  });
}

async function startSeamScenario(
  page: Page,
  input: Locator,
  command = "seams",
): Promise<void> {
  await page.evaluate(() => {
    const debug = (window as Window & { __browserTtyDebug?: DebugState })
      .__browserTtyDebug;
    if (debug === undefined) throw new Error("Debug frames are unavailable");
    debug.clear();
  });
  await input.focus();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect
    .poll(async () =>
      (await debugFrames(page))
        .at(-1)
        ?.rows.some((row) => Math.abs(row.y - Math.round(row.y)) > 0.001),
    )
    .toBe(true);
}

async function verticalPixelColors(
  page: Page,
  locator: Locator,
  cssX: number,
): Promise<string[]> {
  const base64 = (await locator.screenshot({ animations: "allow" })).toString(
    "base64",
  );
  return page.evaluate(
    async ({ data, x }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (context === null) throw new Error("Canvas 2D is unavailable");
      context.drawImage(image, 0, 0);
      const physicalX = Math.min(
        image.naturalWidth - 1,
        Math.max(0, Math.round(x * devicePixelRatio)),
      );
      const pixels = context.getImageData(
        physicalX,
        0,
        1,
        image.naturalHeight,
      ).data;
      const colors: string[] = [];
      for (let offset = 0; offset < pixels.length; offset += 4) {
        colors.push(
          `${pixels[offset]},${pixels[offset + 1]},${pixels[offset + 2]},${pixels[offset + 3]}`,
        );
      }
      return colors;
    },
    { data: base64, x: cssX },
  );
}

async function backgroundSample(rows: Locator): Promise<{
  color: string;
  x: number;
}> {
  return rows.evaluate((element) => {
    const run = Array.from(
      element.querySelectorAll<HTMLElement>(".terminal-cell-background"),
    ).find((candidate) => candidate.getBoundingClientRect().width > 2);
    if (run === undefined) throw new Error("Seam background run is unavailable");
    const rowsBounds = element.getBoundingClientRect();
    const runBounds = run.getBoundingClientRect();
    return {
      color: getComputedStyle(run).backgroundColor,
      x:
        runBounds.left -
        rowsBounds.left +
        Math.max(1, Math.min(runBounds.width - 1, runBounds.width * 0.8)),
    };
  });
}

function isExpectedColor(color: string, expectedColor: string): boolean {
  const [red, green, blue, alpha] = color.split(",").map(Number);
  const expected = expectedColor.match(/^rgba?\((\d+), (\d+), (\d+)/);
  if (expected === null) throw new Error(`Unsupported color: ${expectedColor}`);
  return (
    alpha === 255 &&
    Math.abs(red - Number(expected[1])) <= 2 &&
    Math.abs(green - Number(expected[2])) <= 2 &&
    Math.abs(blue - Number(expected[3])) <= 2
  );
}

async function expectSeamless(
  colors: () => Promise<string[]>,
  edgePixels: number,
  expectedColor: string,
): Promise<void> {
  // A screenshot can straddle compositor frames while rows are moving. Wait
  // for one complete frame instead of treating that capture artifact as a
  // row-background seam.
  await expect
    .poll(async () =>
      badSeamPixelCount(await colors(), edgePixels, expectedColor),
    )
    .toBe(0);
}

function badSeamPixelCount(
  colors: string[],
  edgePixels: number,
  expectedColor: string,
): number {
  const end = edgePixels === 0 ? colors.length : -edgePixels;
  return colors
    .slice(edgePixels, end)
    .filter((color) => !isExpectedColor(color, expectedColor)).length;
}

test("paints seamless row backgrounds at rest and during fractional motion", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  await startSeamScenario(page, input);
  const rows = terminal.locator(".terminal-rows");
  const sample = await backgroundSample(rows);
  await expectSeamless(
    () => verticalPixelColors(page, rows, sample.x),
    2,
    sample.color,
  );

  await expect(terminal).toContainText("SEAM_DONE");
  await expect
    .poll(async () =>
      (await debugFrames(page)).at(-1)?.rows.every(
        (row) =>
          row.phase === "present" &&
          row.y === row.targetY &&
          row.velocity === 0,
      ),
    )
    .toBe(true);
  await expectSeamless(
    () => verticalPixelColors(page, rows, sample.x),
    2,
    sample.color,
  );
});

test("paints indexed-color row backgrounds seamlessly during motion", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  await startSeamScenario(page, input, "seams-indexed");
  const rows = terminal.locator(".terminal-rows");
  const sample = await backgroundSample(rows);
  await expectSeamless(
    () => verticalPixelColors(page, rows, sample.x),
    2,
    sample.color,
  );
  await expect(terminal).toContainText("INDEXED_SEAM_DONE");
});

test("keeps partial-region backgrounds seamless without bleeding", async ({
  page,
}) => {
  const { input, terminal } = await openTerminal(page);
  await startSeamScenario(page, input, "seams-partial");
  const rows = terminal.locator(".terminal-rows");
  const sample = await backgroundSample(rows);
  const rowHeight = await terminal
    .locator(".terminal-row")
    .first()
    .evaluate((element) => element.getBoundingClientRect().height);
  const devicePixelRatio = await page.evaluate(() => window.devicePixelRatio);
  const rowPixels = Math.round(rowHeight * devicePixelRatio);
  await expectSeamless(
    async () => {
      const colors = await verticalPixelColors(page, rows, sample.x);
      return colors.slice(rowPixels + 2, colors.length - rowPixels - 2);
    },
    0,
    sample.color,
  );
  const colors = await verticalPixelColors(page, rows, sample.x);
  expect(isExpectedColor(colors[Math.floor(rowPixels / 2)], sample.color)).toBe(
    false,
  );
  expect(
    isExpectedColor(
      colors[colors.length - 1 - Math.floor(rowPixels / 2)],
      sample.color,
    ),
  ).toBe(false);
  await expect(terminal).toContainText("PARTIAL_SEAM_DONE");
});

test("keeps animated row backgrounds seamless at high device pixel ratio", async ({
  browser,
}) => {
  const context = await browser.newContext({ deviceScaleFactor: 2 });
  const page = await context.newPage();
  try {
    const { input, terminal } = await openTerminal(page);
    await startSeamScenario(page, input);
    const rows = terminal.locator(".terminal-rows");
    const sample = await backgroundSample(rows);
    await expect
      .poll(() =>
        rows.evaluate((element) =>
          getComputedStyle(element)
            .getPropertyValue("--terminal-device-pixel")
            .trim(),
        ),
      )
      .toBe("0.5px");
    await expectSeamless(
      () => verticalPixelColors(page, rows, sample.x),
      4,
      sample.color,
    );
  } finally {
    await context.close();
  }
});
