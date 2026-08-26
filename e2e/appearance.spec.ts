import { expect, type APIRequestContext, type Locator, type Page, test } from "@playwright/test";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { PublicAppearanceSnapshot } from "../shared/appearance-protocol.js";
import {
  E2E_BACKGROUND_PNG,
  E2E_BACKGROUND_WEBM,
} from "./fixtures/appearance-media.mjs";

const CONFIG_FILE = requiredEnvironment("BROWSER_TTY_E2E_CONFIG_FILE");
const DATA_ROOT = requiredEnvironment("BROWSER_TTY_E2E_DATA_ROOT");
const DEFAULT_CONFIG = "version = 1\n";
const TEST_BUNDLES = [
  join(DATA_ROOT, "backgrounds/e2e-hot-image"),
  join(DATA_ROOT, "backgrounds/e2e-repair-image"),
  join(DATA_ROOT, "backgrounds/e2e-video"),
  join(DATA_ROOT, "fonts/e2e-hot-font"),
  join(DATA_ROOT, "themes/e2e-hot-theme"),
] as const;
const MAX_BACKGROUND_PIXELS = 4_194_304;
let temporarySequence = 0;

interface AppearanceDrawDebug {
  drawTimes: number[];
  visibilityStates: string[];
}

interface AppearanceVideoDebug {
  events: Array<{
    readonly action: "pause" | "play";
    readonly visibility: DocumentVisibilityState;
  }>;
}

declare global {
  interface Window {
    __appearanceDrawDebug?: AppearanceDrawDebug;
    __appearanceTestVisibility?: DocumentVisibilityState;
    __appearanceVideoDebug?: AppearanceVideoDebug;
    __setAppearanceTestVisibility?: (
      state: DocumentVisibilityState,
    ) => void;
  }
}

async function installVisibilityEmulation(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const nativeVisibility = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "visibilityState",
    );
    window.__appearanceTestVisibility = "visible";
    Object.defineProperty(Document.prototype, "visibilityState", {
      configurable: true,
      get: function (this: Document): DocumentVisibilityState {
        return (
          this.defaultView?.__appearanceTestVisibility ??
          (nativeVisibility?.get?.call(this) as
            | DocumentVisibilityState
            | undefined) ??
          "visible"
        );
      },
    });
    window.__setAppearanceTestVisibility = (state) => {
      window.__appearanceTestVisibility = state;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  });
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be provided by e2e/run-playwright.mjs`);
  }
  return value;
}

async function atomicWrite(
  path: string,
  contents: string | Uint8Array,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  temporarySequence += 1;
  const temporary = join(
    dirname(path),
    `.${basename(path)}.e2e-${process.pid}-${temporarySequence}`,
  );
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}

async function writeConfig(contents: string): Promise<void> {
  await atomicWrite(CONFIG_FILE, contents);
}

async function readSnapshot(
  request: APIRequestContext,
): Promise<PublicAppearanceSnapshot> {
  const response = await request.get("/api/v1/appearance", {
    headers: { Accept: "application/json" },
  });
  expect(response.ok()).toBe(true);
  return response.json() as Promise<PublicAppearanceSnapshot>;
}

async function waitForDefaultAppearance(
  request: APIRequestContext,
): Promise<void> {
  await expect
    .poll(async () => {
      const snapshot = await readSnapshot(request);
      return {
        background: snapshot.background.preset,
        font: snapshot.font.preset,
        theme: snapshot.theme.preset,
      };
    })
    .toEqual({
      background: "solid",
      font: "jetbrains-mono-nerd",
      theme: "default",
    });
}

async function restoreIsolatedAppearance(
  request: APIRequestContext,
): Promise<void> {
  await writeConfig(DEFAULT_CONFIG);
  await Promise.all(
    TEST_BUNDLES.map((path) => rm(path, { force: true, recursive: true })),
  );
  await waitForDefaultAppearance(request);
}

async function openTerminal(page: Page): Promise<{
  readonly input: Locator;
  readonly shell: Locator;
  readonly terminal: Locator;
}> {
  const response = await page.goto("/");
  expect(response?.ok()).toBe(true);
  const input = page.getByTestId("terminal-input");
  const terminal = page.getByTestId("terminal");
  const shell = page.locator(".terminal-shell");
  await expect(page.getByTestId("connection-status")).toContainText(
    /connected/i,
  );
  await expect(terminal).toContainText("PTY_READY");
  await expect(shell).toHaveAttribute(
    "data-appearance-revision",
    /^[a-f0-9]{64}$/u,
  );
  return { input, shell, terminal };
}

async function sendCommand(
  page: Page,
  input: Locator,
  command: string,
): Promise<void> {
  await input.focus();
  await expect(input).toBeFocused();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

function dimensions(
  terminalText: string,
  marker: "DIMENSIONS" | "RESIZE",
): { readonly columns: number; readonly rows: number } | undefined {
  const matches = [
    ...terminalText.matchAll(new RegExp(`PTY_${marker}:(\\d+)x(\\d+)`, "gu")),
  ];
  const match = matches.at(-1);
  return match === undefined
    ? undefined
    : { columns: Number(match[1]), rows: Number(match[2]) };
}

async function installTheme(id: string): Promise<void> {
  await atomicWrite(
    join(DATA_ROOT, `themes/${id}/theme.toml`),
    `version = 1
foreground = "#f1e8ff"
background = "#101820"
cursor = "#fedcba"
muted = "#708090"
border = "#345678"
palette = [
  "#010203", "#aa1122", "#22aa44", "#bb9922",
  "#3355cc", "#aa44cc", "#22aabb", "#ccddee",
  "#556677", "#ff4455", "#66dd88", "#ffcc55",
  "#6699ff", "#dd77ee", "#55ddee", "#ffffff",
]
`,
  );
}

async function installImage(id: string): Promise<string> {
  const directory = join(DATA_ROOT, `backgrounds/${id}`);
  const image = join(directory, "background.png");
  await atomicWrite(image, E2E_BACKGROUND_PNG);
  await atomicWrite(
    join(directory, "background.toml"),
    `version = 1\ntype = "image"\nfile = "background.png"\n`,
  );
  return image;
}

async function installVideo(id: string): Promise<void> {
  const directory = join(DATA_ROOT, `backgrounds/${id}`);
  await atomicWrite(join(directory, "background.webm"), E2E_BACKGROUND_WEBM);
  await atomicWrite(join(directory, "poster.png"), E2E_BACKGROUND_PNG);
  await atomicWrite(
    join(directory, "background.toml"),
    `version = 1
type = "video"
file = "background.webm"
poster = "poster.png"
`,
  );
}

async function installFont(id: string): Promise<void> {
  const source = join(DATA_ROOT, "fonts/jetbrains-mono-nerd");
  const destination = join(DATA_ROOT, `fonts/${id}`);
  await mkdir(destination, { mode: 0o700, recursive: true });
  for (const face of [
    "regular.woff2",
    "bold.woff2",
    "italic.woff2",
    "bold-italic.woff2",
  ]) {
    await atomicWrite(
      join(destination, face),
      await readFile(join(source, face)),
    );
  }
  await atomicWrite(
    join(destination, "font.toml"),
    `version = 1

[faces]
regular = "regular.woff2"
bold = "bold.woff2"
italic = "italic.woff2"
bold_italic = "bold-italic.woff2"
`,
  );
}

async function waitForNewRevision(
  shell: Locator,
  previousRevision: string,
): Promise<string> {
  await expect
    .poll(() => shell.getAttribute("data-appearance-revision"))
    .toMatch(/^[a-f0-9]{64}$/u);
  await expect
    .poll(() => shell.getAttribute("data-appearance-revision"))
    .not.toBe(previousRevision);
  const revision = await shell.getAttribute("data-appearance-revision");
  if (revision === null) throw new Error("appearance revision was not applied");
  return revision;
}

async function terminalTextStyle(row: Locator, marker: string): Promise<{
  readonly backgroundColor: string;
  readonly opacity: string;
} | undefined> {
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
          opacity: getComputedStyle(glyph).opacity,
        };
      }
      offset += length;
    }
    return undefined;
  }, marker);
}

test.describe("isolated XDG appearance runtime", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeEach(async ({ request }) => {
    await restoreIsolatedAppearance(request);
  });

  test.afterEach(async ({ request }) => {
    await restoreIsolatedAppearance(request);
  });

  test("loads the packaged default bundle through sanitized immutable assets", async ({
    page,
    request,
  }) => {
    const snapshot = await readSnapshot(request);
    expect(snapshot).toMatchObject({
      version: 1,
      font: { preset: "jetbrains-mono-nerd", size: 14 },
      theme: { preset: "default" },
      background: { kind: "solid", preset: "solid" },
    });
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(DATA_ROOT);
    expect(serialized).not.toContain("canonicalPath");
    expect(serialized).not.toContain("file://");

    for (const face of snapshot.font.faces) {
      expect(face.url).toMatch(
        new RegExp(
          `^/api/v1/appearance/assets/${snapshot.revision}/[a-f0-9]{64}$`,
          "u",
        ),
      );
      const response = await request.get(face.url);
      expect(response.status()).toBe(200);
      expect(response.headers()).toMatchObject({
        "cache-control": "public, max-age=31536000, immutable",
        "content-disposition": "inline",
        "content-type": "font/woff2",
        "cross-origin-resource-policy": "same-origin",
        "x-content-type-options": "nosniff",
      });
      expect((await response.body()).subarray(0, 4).toString("ascii")).toBe(
        "wOF2",
      );
    }

    const { shell } = await openTerminal(page);
    const family = snapshot.font.family;
    await expect
      .poll(() =>
        page.evaluate(
          (fontFamily) => document.fonts.check(`14px ${JSON.stringify(fontFamily)}`),
          family,
        ),
      )
      .toBe(true);
    await expect(page.locator(".terminal-screen")).toHaveCSS(
      "font-family",
      new RegExp(family, "u"),
    );
  });

  test("atomically hot-reloads font, theme, and image without replacing the PTY", async ({
    page,
  }) => {
    const { input, shell, terminal } = await openTerminal(page);
    await sendCommand(page, input, "identity");
    await sendCommand(page, input, "dimensions");
    await expect(terminal).toContainText(/PTY_DIMENSIONS:\d+x\d+/u);
    const initialText = (await terminal.textContent()) ?? "";
    const initialPid = [...initialText.matchAll(/PTY_PID:(\d+)/gu)].at(-1)?.[1];
    const initialDimensions = dimensions(initialText, "DIMENSIONS");
    const initialRevision = await shell.getAttribute("data-appearance-revision");
    expect(initialPid).toBeDefined();
    expect(initialDimensions).toBeDefined();
    expect(initialRevision).not.toBeNull();

    await Promise.all([
      installFont("e2e-hot-font"),
      installTheme("e2e-hot-theme"),
      installImage("e2e-hot-image"),
    ]);
    await writeConfig(`version = 1

[terminal.font]
preset = "e2e-hot-font"
size = 21
line_height = 1.7
features = ["liga"]

[appearance]
theme = "e2e-hot-theme"

[appearance.background]
preset = "e2e-hot-image"
shade = 0.23
`);

    await waitForNewRevision(shell, initialRevision ?? "");
    const backgroundSource = page.locator(".terminal-background-source");
    await expect(backgroundSource).toHaveAttribute("data-background-kind", "image");
    await expect(backgroundSource).toHaveAttribute("data-background-backend", "image");
    const image = backgroundSource.locator("img");
    await expect(image).toHaveCount(1);
    await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(8);
    await expect(input).toBeFocused();

    const applied = await shell.evaluate((element) => {
      const style = element.style;
      const screen = element.querySelector<HTMLElement>(".terminal-screen");
      const background = element.querySelector<HTMLElement>(".terminal-background");
      const source = element.querySelector<HTMLElement>(".terminal-background-source");
      const media = source?.firstElementChild as HTMLElement | null;
      return {
        background: style.getPropertyValue("--terminal-bg"),
        backgroundPointerEvents:
          background === null ? "" : getComputedStyle(background).pointerEvents,
        border: style.getPropertyValue("--terminal-border"),
        family: style.getPropertyValue("--terminal-font-family"),
        features: style.getPropertyValue("--terminal-font-features"),
        foreground: style.getPropertyValue("--terminal-fg"),
        fontSize: screen === null ? "" : getComputedStyle(screen).fontSize,
        mediaPointerEvents: media === null ? "" : getComputedStyle(media).pointerEvents,
      };
    });
    expect(applied).toMatchObject({
      background: "#101820",
      backgroundPointerEvents: "none",
      border: "#345678",
      features: '"liga" 1',
      foreground: "#f1e8ff",
      fontSize: "21px",
      mediaPointerEvents: "none",
    });
    expect(applied.family).toMatch(/^"BrowserTTY-[a-f0-9]{24}", monospace$/u);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const family = document
            .querySelector<HTMLElement>(".terminal-shell")
            ?.style.getPropertyValue("--terminal-font-family")
            .split(",")[0];
          return family === undefined ? false : document.fonts.check(`21px ${family}`);
        }),
      )
      .toBe(true);

    await expect
      .poll(async () => {
        const resized = dimensions((await terminal.textContent()) ?? "", "RESIZE");
        return Boolean(
          resized !== undefined &&
            (resized.columns !== initialDimensions?.columns ||
              resized.rows !== initialDimensions?.rows),
        );
      })
      .toBe(true);

    await sendCommand(page, input, "identity");
    await sendCommand(page, input, "truecolor");
    const updatedText = (await terminal.textContent()) ?? "";
    const pids = [...updatedText.matchAll(/PTY_PID:(\d+)/gu)].map(
      (match) => match[1],
    );
    expect(pids.at(-1)).toBe(initialPid);
    const coloredRow = terminal.locator(".terminal-row", {
      hasText: "RGB_SEMICOLON",
    });
    await expect(coloredRow).toHaveCount(1);
    expect(await terminalTextStyle(coloredRow, "RGB_SEMICOLON")).toEqual({
      backgroundColor: "rgb(233, 144, 169)",
      opacity: "1",
    });
    const selection = await coloredRow.evaluate((row, marker) => {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.textContent?.indexOf(marker) ?? -1;
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + marker.length);
        const browserSelection = window.getSelection();
        browserSelection?.removeAllRanges();
        browserSelection?.addRange(range);
        return browserSelection?.toString() ?? "";
      }
      return "";
    }, "RGB_SEMICOLON");
    expect(selection).toBe("RGB_SEMICOLON");
    await sendCommand(page, input, "ping");
    await expect(terminal).toContainText("PTY_RESPONSE:pong");
  });

  test("retains the last good appearance across invalid TOML and a corrupt asset, then repairs", async ({
    page,
    request,
  }) => {
    const imagePath = await installImage("e2e-repair-image");
    await writeConfig(`version = 1
[appearance.background]
preset = "e2e-repair-image"
shade = 0.2
`);
    const { input, shell, terminal } = await openTerminal(page);
    await expect(page.locator(".terminal-background-source img")).toHaveCount(1);
    const first = await readSnapshot(request);
    expect(first.background.kind).toBe("image");
    const firstRevision = first.revision;

    await writeConfig("version = [ definitely invalid TOML\n");
    await page.waitForTimeout(350);
    expect((await readSnapshot(request)).revision).toBe(firstRevision);
    await expect(shell).toHaveAttribute("data-appearance-revision", firstRevision);

    await writeConfig(`version = 1
[appearance.background]
preset = "e2e-repair-image"
shade = 0.31
`);
    const repairedConfigRevision = await waitForNewRevision(shell, firstRevision);

    const beforeCorruption = await readSnapshot(request);
    if (beforeCorruption.background.kind !== "image") {
      throw new Error("repair fixture did not resolve to an image background");
    }
    await atomicWrite(imagePath, Buffer.from("not a PNG", "utf8"));
    await page.waitForTimeout(350);
    expect((await readSnapshot(request)).revision).toBe(repairedConfigRevision);
    await expect(shell).toHaveAttribute(
      "data-appearance-revision",
      repairedConfigRevision,
    );
    await expect(page.locator(".terminal-background-source img")).toHaveCount(1);
    const retainedAsset = await request.get(beforeCorruption.background.url);
    expect(retainedAsset.status()).toBe(200);
    expect(await retainedAsset.body()).toEqual(E2E_BACKGROUND_PNG);

    await atomicWrite(imagePath, E2E_BACKGROUND_PNG);
    await writeConfig(`version = 1
[appearance.background]
preset = "e2e-repair-image"
shade = 0.42
`);
    const repairedAssetRevision = await waitForNewRevision(
      shell,
      repairedConfigRevision,
    );
    const repaired = await readSnapshot(request);
    expect(repaired.revision).toBe(repairedAssetRevision);
    if (repaired.background.kind !== "image") {
      throw new Error("repaired fixture did not resolve to an image background");
    }
    expect((await request.get(repaired.background.url)).status()).toBe(200);
    await sendCommand(page, input, "ping");
    await expect(terminal).toContainText("PTY_RESPONSE:pong");
  });

  test("uses native muted looping video, honors motion and visibility, and serves byte ranges", async ({
    page,
    request,
  }) => {
    await installVideo("e2e-video");
    await writeConfig(`version = 1
[appearance.background]
preset = "e2e-video"
shade = 0.18
`);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await installVisibilityEmulation(page);
    await page.addInitScript(() => {
      window.__appearanceVideoDebug = { events: [] };
      const mediaPrototype = HTMLMediaElement.prototype;
      const originalPause = mediaPrototype.pause;
      const originalPlay = mediaPrototype.play;
      Object.defineProperties(mediaPrototype, {
        pause: {
          configurable: true,
          value: function (this: HTMLMediaElement): void {
            window.__appearanceVideoDebug?.events.push({
              action: "pause",
              visibility: document.visibilityState,
            });
            Reflect.apply(originalPause, this, []);
          },
          writable: true,
        },
        play: {
          configurable: true,
          value: function (this: HTMLMediaElement): Promise<void> {
            window.__appearanceVideoDebug?.events.push({
              action: "play",
              visibility: document.visibilityState,
            });
            return Reflect.apply(originalPlay, this, []) as Promise<void>;
          },
          writable: true,
        },
      });
    });
    await openTerminal(page);
    const video = page.locator(".terminal-background-source video");
    await expect(video).toHaveCount(1);
    await expect
      .poll(() =>
        video.evaluate((element: HTMLVideoElement) => ({
          autoplay: element.autoplay,
          controls: element.controls,
          defaultMuted: element.defaultMuted,
          loop: element.loop,
          muted: element.muted,
          paused: element.paused,
          playsInline: element.playsInline,
          readyState: element.readyState,
        })),
      )
      .toMatchObject({
        autoplay: false,
        controls: false,
        defaultMuted: true,
        loop: true,
        muted: true,
        paused: true,
        playsInline: true,
        readyState: expect.any(Number),
      });
    expect(
      await video.evaluate((element: HTMLVideoElement) => element.readyState),
    ).toBeGreaterThanOrEqual(2);

    const snapshot = await readSnapshot(request);
    if (snapshot.background.kind !== "video") {
      throw new Error("video fixture did not resolve to a video background");
    }
    expect(snapshot.background.muted).toBe(true);
    expect(snapshot.background.posterUrl).toMatch(
      new RegExp(
        `^/api/v1/appearance/assets/${snapshot.revision}/[a-f0-9]{64}$`,
        "u",
      ),
    );
    if (snapshot.background.posterUrl === undefined) {
      throw new Error("video fixture did not expose its poster asset");
    }
    expect((await request.get(snapshot.background.posterUrl)).status()).toBe(200);
    await expect
      .poll(() => video.evaluate((element: HTMLVideoElement) => element.poster))
      .toContain(snapshot.background.posterUrl);
    const range = await request.get(snapshot.background.url, {
      headers: { Range: "bytes=0-15" },
    });
    expect(range.status()).toBe(206);
    expect(range.headers()).toMatchObject({
      "accept-ranges": "bytes",
      "content-length": "16",
      "content-range": `bytes 0-15/${E2E_BACKGROUND_WEBM.length}`,
      "content-type": "video/webm",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
    });
    expect((await range.body()).subarray(0, 4)).toEqual(
      E2E_BACKGROUND_WEBM.subarray(0, 4),
    );
    expect(
      (
        await request.get(snapshot.background.url, {
          headers: { Range: "bytes=999999-1000000" },
        })
      ).status(),
    ).toBe(416);

    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);

    await page.evaluate(() => window.__setAppearanceTestVisibility?.("hidden"));
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe("hidden");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
    await page.evaluate(() => window.__setAppearanceTestVisibility?.("visible"));
    await expect
      .poll(() => page.evaluate(() => window.__appearanceVideoDebug?.events ?? []))
      .toEqual(
        expect.arrayContaining([
          { action: "pause", visibility: "hidden" },
          { action: "play", visibility: "visible" },
        ]),
      );
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
  });

  test("bounds procedural rendering and throttles the Canvas fallback for motion and visibility", async ({
    context,
    page,
  }) => {
    await writeConfig(`version = 1
[appearance.background]
preset = "aurora"
shade = 0.12
fps = 5
render_scale = 1.0
`);

    await openTerminal(page);
    const automaticSource = page.locator(".terminal-background-source");
    const webGlSupported = await page.evaluate(
      () => document.createElement("canvas").getContext("webgl2") !== null,
    );
    await expect(automaticSource).toHaveAttribute(
      "data-background-backend",
      webGlSupported ? "webgl2" : "canvas2d",
    );
    await page.close();

    const fallback = await context.newPage();
    await installVisibilityEmulation(fallback);
    await fallback.addInitScript(() => {
      window.__appearanceDrawDebug = {
        drawTimes: [],
        visibilityStates: [document.visibilityState],
      };
      document.addEventListener("visibilitychange", () => {
        window.__appearanceDrawDebug?.visibilityStates.push(
          document.visibilityState,
        );
      });
      const canvasPrototype = HTMLCanvasElement.prototype;
      const originalGetContext = canvasPrototype.getContext;
      Object.defineProperty(canvasPrototype, "getContext", {
        configurable: true,
        value: function (
          this: HTMLCanvasElement,
          contextId: string,
          ...arguments_: unknown[]
        ): unknown {
          if (contextId === "webgl2") return null;
          return Reflect.apply(originalGetContext, this, [
            contextId,
            ...arguments_,
          ]);
        },
        writable: true,
      });
      const contextPrototype = CanvasRenderingContext2D.prototype;
      const originalFillRect = contextPrototype.fillRect;
      Object.defineProperty(contextPrototype, "fillRect", {
        configurable: true,
        value: function (
          this: CanvasRenderingContext2D,
          x: number,
          y: number,
          width: number,
          height: number,
        ): void {
          if (
            this.canvas.dataset.backgroundBackend === "canvas2d" &&
            this.globalCompositeOperation === "source-over"
          ) {
            window.__appearanceDrawDebug?.drawTimes.push(performance.now());
          }
          Reflect.apply(originalFillRect, this, [x, y, width, height]);
        },
        writable: true,
      });
    });
    await fallback.emulateMedia({ reducedMotion: "reduce" });
    await fallback.setViewportSize({ width: 2_500, height: 1_800 });
    const { input, terminal } = await openTerminal(fallback);
    const source = fallback.locator(".terminal-background-source");
    await expect(source).toHaveAttribute("data-background-backend", "canvas2d");
    const canvasMetrics = await source.locator("canvas").evaluate((canvas) => ({
      cssPixels: canvas.parentElement === null
        ? 0
        : canvas.parentElement.clientWidth * canvas.parentElement.clientHeight,
      height: canvas.height,
      pixels: canvas.width * canvas.height,
      width: canvas.width,
    }));
    expect(canvasMetrics.cssPixels).toBeGreaterThan(MAX_BACKGROUND_PIXELS);
    expect(canvasMetrics.pixels).toBeLessThanOrEqual(MAX_BACKGROUND_PIXELS);
    expect(canvasMetrics.width).toBeLessThanOrEqual(4_096);
    expect(canvasMetrics.height).toBeLessThanOrEqual(4_096);

    await fallback.waitForTimeout(250);
    const reducedCount = await fallback.evaluate(
      () => window.__appearanceDrawDebug?.drawTimes.length ?? 0,
    );
    await fallback.waitForTimeout(600);
    expect(
      await fallback.evaluate(
        (baseline) =>
          (window.__appearanceDrawDebug?.drawTimes.length ?? 0) - baseline,
        reducedCount,
      ),
    ).toBe(0);

    await fallback.emulateMedia({ reducedMotion: "no-preference" });
    const cadenceStart = await fallback.evaluate(
      () => window.__appearanceDrawDebug?.drawTimes.length ?? 0,
    );
    await fallback.waitForTimeout(1_300);
    const cadenceDraws = await fallback.evaluate(
      (baseline) =>
        (window.__appearanceDrawDebug?.drawTimes.length ?? 0) - baseline,
      cadenceStart,
    );
    expect(cadenceDraws).toBeGreaterThanOrEqual(3);
    expect(cadenceDraws).toBeLessThanOrEqual(9);

    await fallback.emulateMedia({ reducedMotion: "reduce" });
    await fallback.waitForTimeout(250);
    const pausedCount = await fallback.evaluate(
      () => window.__appearanceDrawDebug?.drawTimes.length ?? 0,
    );
    await fallback.waitForTimeout(600);
    expect(
      await fallback.evaluate(
        (baseline) =>
          (window.__appearanceDrawDebug?.drawTimes.length ?? 0) - baseline,
        pausedCount,
      ),
    ).toBe(0);

    await fallback.emulateMedia({ reducedMotion: "no-preference" });
    await fallback.waitForTimeout(350);
    const visibleCount = await fallback.evaluate(
      () => window.__appearanceDrawDebug?.drawTimes.length ?? 0,
    );
    await fallback.evaluate(() =>
      window.__setAppearanceTestVisibility?.("hidden"),
    );
    await new Promise((resolve) => setTimeout(resolve, 700));
    await fallback.evaluate(() =>
      window.__setAppearanceTestVisibility?.("visible"),
    );
    await fallback.emulateMedia({ reducedMotion: "reduce" });
    await fallback.waitForTimeout(100);
    const afterFrozen = await fallback.evaluate(() => ({
      count: window.__appearanceDrawDebug?.drawTimes.length ?? 0,
      states: window.__appearanceDrawDebug?.visibilityStates ?? [],
    }));
    expect(afterFrozen.count - visibleCount).toBeLessThanOrEqual(2);
    expect(afterFrozen.states).toContain("hidden");
    expect(afterFrozen.states.at(-1)).toBe("visible");

    await sendCommand(fallback, input, "ping");
    await expect(terminal).toContainText("PTY_RESPONSE:pong");
  });
});
