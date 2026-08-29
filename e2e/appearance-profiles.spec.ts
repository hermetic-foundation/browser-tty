import {
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { PublicAppearanceCatalog } from "../shared/appearance-protocol.js";
import { SEQUENCE_HEADER_BYTES } from "../shared/session-protocol.js";
import {
  MAX_BACKGROUND_MEDIA_DIMENSION,
  WEBGPU_AURORA_SHADER,
} from "../src/appearance/background-engine.js";
import {
  E2E_BACKGROUND_PNG,
  E2E_BACKGROUND_WEBM,
} from "./fixtures/appearance-media.mjs";

const CONFIG_FILE = requiredEnvironment("BROWSER_TTY_E2E_CONFIG_FILE");
const DATA_ROOT = requiredEnvironment("BROWSER_TTY_E2E_DATA_ROOT");
const DEFAULT_CONFIG = "version = 1\n";
const PROFILE_STORAGE_KEY = "browser-tty.appearance-profile.v1";
const MAX_BACKGROUND_PIXELS = 4_194_304;
const CUSTOM_BUNDLES = [
  join(DATA_ROOT, "backgrounds/e2e-profiles-image"),
  join(DATA_ROOT, "backgrounds/e2e-profiles-video"),
  join(DATA_ROOT, "themes/e2e-profiles-ember"),
  join(DATA_ROOT, "themes/e2e-profiles-ocean"),
  join(DATA_ROOT, "themes/e2e-profiles-paper"),
] as const;
let temporarySequence = 0;

interface TerminalPage {
  readonly input: Locator;
  readonly profileSelect: Locator;
  readonly profileStatus: Locator;
  readonly shell: Locator;
  readonly source: Locator;
  readonly terminal: Locator;
}

interface StoredAppearanceProfile {
  readonly version: 1;
  readonly sessionId: string;
  readonly profileId: string;
}

interface CanvasDrawDebug {
  readonly draws: number[];
  readonly visibilityStates: DocumentVisibilityState[];
}

interface ShortcutObservation {
  readonly altKey: boolean;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly defaultPrevented: boolean;
  readonly shiftKey: boolean;
}

interface WebGpuProbeResult {
  readonly adapter: boolean;
  readonly compilationErrors: readonly string[];
  readonly device: boolean;
  readonly deviceLost: boolean;
  readonly failure?: string;
  readonly gpu: boolean;
  readonly pipeline: boolean;
  readonly submitted: boolean;
}

declare global {
  interface Window {
    __profileCanvasDrawDebug?: CanvasDrawDebug;
    __profileShortcutObservations?: ShortcutObservation[];
    __profileTestVisibility?: DocumentVisibilityState;
    __setProfileTestVisibility?: (state: DocumentVisibilityState) => void;
  }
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
  await mkdir(dirname(path), { mode: 0o700, recursive: true });
  temporarySequence += 1;
  const temporary = join(
    dirname(path),
    `.${basename(path)}.profiles-e2e-${process.pid}-${temporarySequence}`,
  );
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}

async function writeConfig(contents: string): Promise<void> {
  await atomicWrite(CONFIG_FILE, contents);
}

async function readCatalog(
  request: APIRequestContext,
): Promise<PublicAppearanceCatalog> {
  const response = await request.get("/api/v1/appearance/catalog", {
    headers: { Accept: "application/json" },
  });
  expect(response.ok()).toBe(true);
  return response.json() as Promise<PublicAppearanceCatalog>;
}

async function restoreIsolatedAppearance(
  request: APIRequestContext,
): Promise<void> {
  await writeConfig(DEFAULT_CONFIG);
  await Promise.all(
    CUSTOM_BUNDLES.map((path) => rm(path, { force: true, recursive: true })),
  );
  await expect
    .poll(async () => {
      const catalog = await readCatalog(request);
      return {
        defaultProfile: catalog.defaultProfile,
        profiles: catalog.profiles.map(({ id }) => id),
      };
    })
    .toEqual({ defaultProfile: "default", profiles: ["default"] });
}

async function installTheme(
  id: "e2e-profiles-ember" | "e2e-profiles-ocean",
): Promise<void> {
  const ocean = id.endsWith("ocean");
  await atomicWrite(
    join(DATA_ROOT, `themes/${id}/theme.toml`),
    `version = 1
foreground = "${ocean ? "#eaf7ff" : "#fff1e8"}"
background = "${ocean ? "#102438" : "#321810"}"
cursor = "${ocean ? "#6ee7ff" : "#ffb36e"}"
muted = "${ocean ? "#759db8" : "#c08a75"}"
border = "${ocean ? "#285778" : "#763c28"}"
palette = [
  "#010203", "#aa1122", "#22aa44", "#bb9922",
  "#3355cc", "#aa44cc", "#22aabb", "#ccddee",
  "#556677", "#ff4455", "#66dd88", "#ffcc55",
  "#6699ff", "#dd77ee", "#55ddee", "#ffffff",
]
`,
  );
}

async function installLightTheme(): Promise<void> {
  await atomicWrite(
    join(DATA_ROOT, "themes/e2e-profiles-paper/theme.toml"),
    `version = 1
foreground = "#17191d"
background = "#f2f3f5"
cursor = "#20242a"
muted = "#59616c"
border = "#aeb4bc"
palette = [
  "#17191d", "#9f2435", "#287a3c", "#866812",
  "#285fa8", "#7b3b9c", "#21758a", "#d5d8dc",
  "#59616c", "#bd3447", "#3a9651", "#aa8519",
  "#3b78c5", "#9654b8", "#3291a8", "#ffffff",
]
`,
  );
}

function lightProfileConfig(includeLight = true): string {
  return `version = 2

[appearance]
default_profile = "default"
theme = "default"

[appearance.background]
preset = "solid"

[appearance.profiles.default]
label = "Default"
${includeLight ? `
[appearance.profiles.paper]
label = "Paper"
theme = "e2e-profiles-paper"
` : ""}`;
}

async function installImage(): Promise<string> {
  const directory = join(DATA_ROOT, "backgrounds/e2e-profiles-image");
  const image = join(directory, "background.png");
  await atomicWrite(image, E2E_BACKGROUND_PNG);
  await atomicWrite(
    join(directory, "background.toml"),
    'version = 1\ntype = "image"\nfile = "background.png"\n',
  );
  return image;
}

async function installVideo(): Promise<void> {
  const directory = join(DATA_ROOT, "backgrounds/e2e-profiles-video");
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

function oversizedPngHeader(): Buffer {
  const bytes = Buffer.from(E2E_BACKGROUND_PNG);
  // PNG dimensions occupy the first eight IHDR data bytes. The runtime
  // validates these bounds before publication, without asking the browser to
  // decode a potentially hostile allocation.
  bytes.writeUInt32BE(8_192, 16);
  bytes.writeUInt32BE(8_192, 20);
  return bytes;
}

async function installProfileFixtures(): Promise<string> {
  const [imagePath] = await Promise.all([
    installImage(),
    installVideo(),
    installTheme("e2e-profiles-ember"),
    installTheme("e2e-profiles-ocean"),
  ]);
  return imagePath;
}

function basicProfilesConfig(options: {
  readonly imageLabel?: string;
  readonly imageShade?: number;
  readonly includeImage?: boolean;
  readonly imagePreset?: string;
} = {}): string {
  const includeImage = options.includeImage ?? true;
  const image = includeImage
    ? `
[appearance.profiles.photo]
label = "${options.imageLabel ?? "Ocean <Focus>"}"
theme = "e2e-profiles-ocean"

[appearance.profiles.photo.background]
preset = "${options.imagePreset ?? "e2e-profiles-image"}"
shade = ${options.imageShade ?? 0.24}
`
    : "";
  return `version = 2

[appearance]
default_profile = "default"
theme = "e2e-profiles-ocean"

[appearance.background]
preset = "solid"
shade = 0.72

[appearance.profiles.default]
label = "Default"

[appearance.profiles.default.background]
preset = "solid"

[appearance.profiles.motion]
label = "Ember Motion"
theme = "e2e-profiles-ember"

[appearance.profiles.motion.background]
preset = "e2e-profiles-video"
shade = 0.18
${image}`;
}

function rendererProfilesConfig(): string {
  return `version = 2

[appearance]
default_profile = "solid"
theme = "e2e-profiles-ocean"

[appearance.background]
preset = "solid"
shade = 0.55
fps = 8
render_scale = 1.0

[appearance.profiles.canvas]
label = "Canvas 2D"

[appearance.profiles.canvas.background]
preset = "aurora-canvas2d"
fps = 8
render_scale = 1.0

[appearance.profiles.gpu]
label = "WebGPU"

[appearance.profiles.gpu.background]
preset = "aurora-webgpu"
fps = 8
render_scale = 1.0

[appearance.profiles.image]
label = "Image"

[appearance.profiles.image.background]
preset = "e2e-profiles-image"
shade = 0.22

[appearance.profiles.solid]
label = "Solid"

[appearance.profiles.solid.background]
preset = "solid"

[appearance.profiles.video]
label = "Video"

[appearance.profiles.video.background]
preset = "e2e-profiles-video"
shade = 0.16

[appearance.profiles.webgl]
label = "WebGL 2"

[appearance.profiles.webgl.background]
preset = "aurora-webgl2"
fps = 8
render_scale = 1.0
`;
}

async function waitForCatalogProfiles(
  request: APIRequestContext,
  profileIds: readonly string[],
): Promise<PublicAppearanceCatalog> {
  await expect
    .poll(async () => (await readCatalog(request)).profiles.map(({ id }) => id))
    .toEqual(profileIds);
  return readCatalog(request);
}

async function openTerminal(page: Page, path = "/"): Promise<TerminalPage> {
  const response = await page.goto(path);
  expect(response?.ok()).toBe(true);
  const terminal = page.getByTestId("terminal");
  const result = {
    input: page.getByTestId("terminal-input"),
    profileSelect: page.getByTestId("appearance-profile-select"),
    profileStatus: page.getByTestId("appearance-profile-status"),
    shell: page.locator(".terminal-shell"),
    source: page.locator(".terminal-background-source"),
    terminal,
  };
  await expect(page.getByTestId("connection-status")).toContainText(
    /connected/i,
  );
  await expect(terminal).toContainText("PTY_READY");
  await expect(result.shell).toHaveAttribute(
    "data-appearance-revision",
    /^[a-f0-9]{64}$/u,
  );
  return result;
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

async function selectProfile(
  terminal: TerminalPage,
  id: string,
): Promise<void> {
  await terminal.profileSelect.selectOption(id);
  await expect(terminal.shell).toHaveAttribute("data-appearance-profile", id);
  await expect(terminal.profileSelect).toHaveValue(id);
  await expect(terminal.profileSelect).not.toHaveAttribute("aria-busy", "true");
}

async function selectProfileWithoutMovingFocus(
  page: Page,
  terminal: TerminalPage,
  id: string,
): Promise<void> {
  await terminal.input.focus();
  await terminal.profileSelect.evaluate((element, profileId) => {
    const select = element as HTMLSelectElement;
    select.value = profileId;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, id);
  await expect(terminal.shell).toHaveAttribute("data-appearance-profile", id);
  await expect(terminal.input).toBeFocused();
}

async function identity(page: Page, terminal: TerminalPage): Promise<string> {
  await sendCommand(page, terminal.input, "identity");
  await expect(terminal.terminal).toContainText(/PTY_PID:\d+/u);
  const matches = [
    ...((await terminal.terminal.textContent()) ?? "").matchAll(/PTY_PID:(\d+)/gu),
  ];
  const pid = matches.at(-1)?.[1];
  if (pid === undefined) throw new Error("PTY identity was not rendered");
  return pid;
}

function lastDimensions(text: string): string | undefined {
  return [...text.matchAll(/PTY_DIMENSIONS:(\d+x\d+)/gu)].at(-1)?.[1];
}

function resizeReports(text: string): number {
  return [...text.matchAll(/PTY_RESIZE:\d+x\d+/gu)].length;
}

async function appearancePreference(page: Page): Promise<StoredAppearanceProfile> {
  return page.evaluate((key) => {
    const serialized = window.sessionStorage.getItem(key);
    if (serialized === null) throw new Error("Appearance preference is missing");
    return JSON.parse(serialized) as StoredAppearanceProfile;
  }, PROFILE_STORAGE_KEY);
}

async function waitForNewRevision(
  shell: Locator,
  previous: string,
): Promise<string> {
  await expect
    .poll(() => shell.getAttribute("data-appearance-revision"))
    .not.toBe(previous);
  const next = await shell.getAttribute("data-appearance-revision");
  if (next === null) throw new Error("Appearance revision was not applied");
  return next;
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

async function installCanvasInstrumentation(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const nativeVisibility = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "visibilityState",
    );
    window.__profileTestVisibility = "visible";
    Object.defineProperty(Document.prototype, "visibilityState", {
      configurable: true,
      get: function (this: Document): DocumentVisibilityState {
        return (
          this.defaultView?.__profileTestVisibility ??
          (nativeVisibility?.get?.call(this) as
            | DocumentVisibilityState
            | undefined) ??
          "visible"
        );
      },
    });
    window.__setProfileTestVisibility = (state) => {
      window.__profileTestVisibility = state;
      document.dispatchEvent(new Event("visibilitychange"));
    };
    window.__profileCanvasDrawDebug = {
      draws: [],
      visibilityStates: [document.visibilityState],
    };
    document.addEventListener("visibilitychange", () => {
      window.__profileCanvasDrawDebug?.visibilityStates.push(
        document.visibilityState,
      );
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
          window.__profileCanvasDrawDebug?.draws.push(performance.now());
        }
        Reflect.apply(originalFillRect, this, [x, y, width, height]);
      },
      writable: true,
    });
  });
}

async function setTestVisibility(
  page: Page,
  state: DocumentVisibilityState,
): Promise<void> {
  await page.evaluate((next) => window.__setProfileTestVisibility?.(next), state);
  await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe(state);
}

async function dispatchPageTransition(
  page: Page,
  type: "pagehide" | "pageshow",
  persisted: boolean,
): Promise<void> {
  await page.evaluate(
    ({ eventType, isPersisted }) => {
      const event = new Event(eventType);
      Object.defineProperty(event, "persisted", { value: isPersisted });
      window.dispatchEvent(event);
    },
    { eventType: type, isPersisted: persisted },
  );
}

async function newPageWithStalePreference(
  context: BrowserContext,
  preference: StoredAppearanceProfile,
): Promise<Page> {
  const page = await context.newPage();
  await page.addInitScript(
    ({ key, value }) => window.sessionStorage.setItem(key, value),
    { key: PROFILE_STORAGE_KEY, value: JSON.stringify(preference) },
  );
  return page;
}

async function probeBuiltInWebGpu(page: Page): Promise<WebGpuProbeResult> {
  return page.evaluate(async (shader) => {
    interface ProbeCompilationInfo {
      readonly messages: readonly {
        readonly message: string;
        readonly type: string;
      }[];
    }
    interface ProbeShaderModule {
      getCompilationInfo(): Promise<ProbeCompilationInfo>;
    }
    interface ProbeRenderPass {
      draw(vertexCount: number): void;
      end(): void;
      setPipeline(pipeline: unknown): void;
    }
    interface ProbeCommandEncoder {
      beginRenderPass(descriptor: object): ProbeRenderPass;
      finish(): unknown;
    }
    interface ProbeDevice {
      readonly lost: Promise<{ readonly message: string; readonly reason: string }>;
      readonly queue: { submit(commands: readonly unknown[]): void };
      createCommandEncoder(): ProbeCommandEncoder;
      createRenderPipelineAsync(descriptor: object): Promise<unknown>;
      createShaderModule(descriptor: { readonly code: string }): ProbeShaderModule;
      destroy(): void;
    }
    interface ProbeAdapter {
      requestDevice(descriptor: {
        readonly requiredFeatures: readonly never[];
        readonly requiredLimits: Readonly<Record<string, never>>;
      }): Promise<ProbeDevice>;
    }
    interface ProbeGpu {
      getPreferredCanvasFormat(): string;
      requestAdapter(options: {
        readonly powerPreference: "low-power";
      }): Promise<ProbeAdapter | null>;
    }
    interface ProbeCanvasContext {
      configure(descriptor: {
        readonly alphaMode: "opaque";
        readonly device: ProbeDevice;
        readonly format: string;
      }): void;
      getCurrentTexture(): { createView(): unknown };
      unconfigure?(): void;
    }

    const gpu = (navigator as Navigator & { readonly gpu?: ProbeGpu }).gpu;
    if (gpu === undefined) {
      return {
        adapter: false,
        compilationErrors: [],
        device: false,
        deviceLost: false,
        gpu: false,
        pipeline: false,
        submitted: false,
      };
    }
    const adapter = await gpu.requestAdapter({ powerPreference: "low-power" });
    if (adapter === null) {
      return {
        adapter: false,
        compilationErrors: [],
        device: false,
        deviceLost: false,
        gpu: true,
        pipeline: false,
        submitted: false,
      };
    }
    const device = await adapter.requestDevice({
      requiredFeatures: [],
      requiredLimits: {},
    });
    const lost = device.lost.then(() => true);
    let context: ProbeCanvasContext | undefined;
    let compilationErrors: string[] = [];
    let failure: string | undefined;
    let pipeline = false;
    let submitted = false;
    try {
      const module = device.createShaderModule({ code: shader });
      const information = await module.getCompilationInfo();
      compilationErrors = information.messages
        .filter(({ type }) => type === "error")
        .map(({ message }) => message);
      if (compilationErrors.length === 0) {
        const format = gpu.getPreferredCanvasFormat();
        const compiled = await device.createRenderPipelineAsync({
          layout: "auto",
          vertex: { module, entryPoint: "vertexMain" },
          fragment: {
            module,
            entryPoint: "fragmentMain",
            targets: [{ format }],
          },
          primitive: { topology: "triangle-list" },
        });
        pipeline = true;
        const canvas = document.createElement("canvas");
        canvas.width = 16;
        canvas.height = 16;
        context = (
          canvas.getContext as unknown as (kind: string) =>
            | ProbeCanvasContext
            | undefined
        ).call(canvas, "webgpu");
        if (context === undefined || context === null) {
          throw new Error("Chromium did not expose a WebGPU canvas context");
        }
        context.configure({ alphaMode: "opaque", device, format });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            {
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              loadOp: "clear",
              storeOp: "store",
              view: context.getCurrentTexture().createView(),
            },
          ],
        });
        pass.setPipeline(compiled);
        pass.draw(3);
        pass.end();
        device.queue.submit([encoder.finish()]);
        submitted = true;
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const deviceLost = await Promise.race([
      lost,
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 500)),
    ]);
    context?.unconfigure?.();
    if (!deviceLost) device.destroy();
    return {
      adapter: true,
      compilationErrors,
      device: true,
      deviceLost,
      ...(failure === undefined ? {} : { failure }),
      gpu: true,
      pipeline,
      submitted,
    };
  }, WEBGPU_AURORA_SHADER);
}

async function destroyNextWebGpuDevice(page: Page): Promise<void> {
  await page.evaluate(async () => {
    interface LossProbeDevice {
      destroy(): void;
    }
    interface LossProbeAdapter {
      requestDevice(descriptor?: object): Promise<LossProbeDevice>;
    }
    interface LossProbeGpu {
      requestAdapter(options: {
        readonly powerPreference: "low-power";
      }): Promise<LossProbeAdapter | null>;
    }
    const gpu = (navigator as Navigator & { readonly gpu?: LossProbeGpu }).gpu;
    if (gpu === undefined) throw new Error("WebGPU is unavailable");
    const adapter = await gpu.requestAdapter({ powerPreference: "low-power" });
    if (adapter === null) throw new Error("A WebGPU adapter is unavailable");
    const prototype = Object.getPrototypeOf(adapter) as {
      requestDevice(descriptor?: object): Promise<LossProbeDevice>;
    };
    const requestDevice = prototype.requestDevice;
    Object.defineProperty(prototype, "requestDevice", {
      configurable: true,
      value: async function (
        this: LossProbeAdapter,
        descriptor?: object,
      ): Promise<LossProbeDevice> {
        const device = await Reflect.apply(requestDevice, this, [descriptor]);
        // Lose the application's next real device after it has had a chance
        // to compile/commit. Loss during preparation is also valid and must
        // select the same downward fallback chain.
        window.setTimeout(() => device.destroy(), 50);
        return device;
      },
      writable: true,
    });
  });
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

async function observeProfileShortcut(page: Page): Promise<void> {
  await page.evaluate(() => {
    const observations: ShortcutObservation[] = [];
    window.__profileShortcutObservations = observations;
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.code !== "KeyA") return;
        queueMicrotask(() => {
          observations.push({
            altKey: event.altKey,
            code: event.code,
            ctrlKey: event.ctrlKey,
            defaultPrevented: event.defaultPrevented,
            shiftKey: event.shiftKey,
          });
        });
      },
      true,
    );
  });
}

test.describe("named appearance profiles", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeEach(async ({ request }) => {
    await restoreIsolatedAppearance(request);
  });

  test.afterEach(async ({ request }) => {
    await restoreIsolatedAppearance(request);
  });

  test("publishes a sanitized catalog and an accessible native selector", async ({
    page,
    request,
  }) => {
    const inputFrames = recordPtyInputFrames(page);
    const terminal = await openTerminal(page);
    const control = page.getByTestId("appearance-profile-control");
    await expect(control).toBeHidden();
    await expect(terminal.profileSelect).toBeDisabled();
    const initialRevision = await terminal.shell.getAttribute(
      "data-appearance-revision",
    );
    if (initialRevision === null) {
      throw new Error("The one-profile catalog revision was not applied");
    }

    await installProfileFixtures();
    await writeConfig(basicProfilesConfig());
    const catalog = await waitForCatalogProfiles(request, [
      "default",
      "motion",
      "photo",
    ]);

    expect(catalog).toMatchObject({
      version: 1,
      defaultProfile: "default",
      profiles: [
        { id: "default", label: "Default" },
        { id: "motion", label: "Ember Motion" },
        { id: "photo", label: "Ocean <Focus>" },
      ],
    });
    expect(catalog.revision).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(catalog)).not.toContain(DATA_ROOT);
    expect(JSON.stringify(catalog)).not.toContain("file://");
    expect(JSON.stringify(catalog)).not.toContain("canonicalPath");

    await waitForNewRevision(terminal.shell, initialRevision);
    await expect(control).toBeVisible();
    await expect(terminal.profileSelect).toBeEnabled();
    await expect(
      page.getByRole("combobox", { name: "Appearance profile" }),
    ).toBeVisible();
    await expect(terminal.profileStatus).toHaveAttribute("role", "status");
    await expect(terminal.profileStatus).toHaveAttribute("aria-live", "polite");
    expect(
      await terminal.profileSelect.locator("option").evaluateAll((options) =>
        options.map((option) => ({
          label: option.textContent,
          value: (option as HTMLOptionElement).value,
        })),
      ),
    ).toEqual([
      { label: "Default", value: "default" },
      { label: "Ember Motion", value: "motion" },
      { label: "Ocean <Focus>", value: "photo" },
    ]);
    await expect(terminal.shell).toHaveAttribute(
      "data-appearance-profile",
      "default",
    );

    await observeProfileShortcut(page);
    await terminal.input.focus();
    const beforeBrowserShortcut = inputFrames.length;
    await page.keyboard.press("Control+Alt+Shift+A");
    await expect(terminal.profileSelect).toBeFocused();
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__profileShortcutObservations?.at(-1),
        ),
      )
      .toMatchObject({
        altKey: true,
        code: "KeyA",
        ctrlKey: true,
        defaultPrevented: true,
        shiftKey: true,
      });
    await page.waitForTimeout(50);
    expect(inputFrames.slice(beforeBrowserShortcut)).toEqual([]);

    await page.keyboard.press("Escape");
    await expect(terminal.input).toBeFocused();
    await page.keyboard.press("Control+Alt+Shift+P");
    await expect(page.getByTestId("passthrough-indicator")).toBeVisible();
    await expect(terminal.input).toBeFocused();
    const beforePassthroughShortcut = inputFrames.length;
    await page.keyboard.press("Control+Alt+Shift+A");
    await expect(terminal.input).toBeFocused();
    await expect
      .poll(() => inputFrames.length)
      .toBeGreaterThan(beforePassthroughShortcut);
    await page.keyboard.press("Control+Alt+Shift+P");
    await expect(page.getByTestId("passthrough-indicator")).toBeHidden();
  });

  test("matches native controls to light themes and returns focus when the picker disappears", async ({
    page,
    request,
  }) => {
    await installLightTheme();
    await writeConfig(lightProfileConfig());
    await waitForCatalogProfiles(request, ["default", "paper"]);
    const terminal = await openTerminal(page);
    const control = page.getByTestId("appearance-profile-control");
    const bar = page.getByTestId("terminal-status-bar");
    await expect(control).toBeVisible();
    expect(
      await control.evaluate(
        (element) =>
          element.closest("[data-testid='terminal-status-bar']") !== null,
      ),
    ).toBe(true);

    await selectProfile(terminal, "paper");
    const lightScheme = await terminal.shell.evaluate((shell) => {
      const bar = shell.querySelector<HTMLElement>(".terminal-status-bar");
      const select = shell.querySelector<HTMLSelectElement>(
        ".appearance-profile-control select",
      );
      if (bar === null || select === null) {
        throw new Error("The themed status controls are missing");
      }
      return {
        bar: getComputedStyle(bar).colorScheme,
        select: getComputedStyle(select).colorScheme,
        shell: getComputedStyle(shell).colorScheme,
      };
    });
    expect(lightScheme).toEqual({ bar: "light", select: "light", shell: "light" });

    await sendCommand(page, terminal.input, "dimensions");
    await expect(terminal.terminal).toContainText(/PTY_DIMENSIONS:\d+x\d+/u);
    const baselineText = (await terminal.terminal.textContent()) ?? "";
    const baselineHeight = (await bar.boundingBox())?.height;
    expect(baselineHeight).toBeDefined();
    const revision = await terminal.shell.getAttribute(
      "data-appearance-revision",
    );
    if (revision === null) throw new Error("The light revision is unavailable");

    await terminal.profileSelect.focus();
    await expect(terminal.profileSelect).toBeFocused();
    await writeConfig(lightProfileConfig(false));
    await waitForNewRevision(terminal.shell, revision);
    await expect(control).toBeHidden();
    await expect(terminal.input).toBeFocused();
    await expect(terminal.shell).toHaveCSS("color-scheme", "dark");
    expect((await bar.boundingBox())?.height).toBeCloseTo(baselineHeight ?? 0, 3);
    const afterText = (await terminal.terminal.textContent()) ?? "";
    expect(resizeReports(afterText)).toBe(resizeReports(baselineText));
    await sendCommand(page, terminal.input, "ping");
    await expect(terminal.terminal).toContainText("PTY_RESPONSE:pong");
  });

  test("keeps two PTYs, grids, focus, scrollback, and opaque ANSI cells independent while profiles change", async ({
    context,
    page,
  }) => {
    await installProfileFixtures();
    await writeConfig(basicProfilesConfig());
    const first = await openTerminal(page, "/?debug=1");
    const secondPage = await context.newPage();
    const second = await openTerminal(secondPage, "/?debug=1");

    const [firstPid, secondPid] = await Promise.all([
      identity(page, first),
      identity(secondPage, second),
    ]);
    expect(firstPid).not.toBe(secondPid);
    await Promise.all([
      sendCommand(page, first.input, "dimensions"),
      sendCommand(secondPage, second.input, "dimensions"),
    ]);
    await expect(first.terminal).toContainText(/PTY_DIMENSIONS:\d+x\d+/u);
    await expect(second.terminal).toContainText(/PTY_DIMENSIONS:\d+x\d+/u);
    await sendCommand(page, first.input, "history 80");
    await expect(first.terminal).toContainText("HISTORY_DONE");
    const scrollbackBefore = Number(
      await first.terminal.getAttribute("data-scrollback-count"),
    );
    expect(scrollbackBefore).toBeGreaterThan(40);
    await page.waitForTimeout(150);
    await secondPage.waitForTimeout(150);
    const firstBefore = (await first.terminal.textContent()) ?? "";
    const secondBefore = (await second.terminal.textContent()) ?? "";

    await selectProfileWithoutMovingFocus(page, first, "photo");
    await selectProfileWithoutMovingFocus(secondPage, second, "motion");
    await expect(first.source).toHaveAttribute("data-background-kind", "image");
    await expect(first.source).toHaveAttribute("data-background-backend", "image");
    await expect(second.source).toHaveAttribute("data-background-kind", "video");
    await expect(second.source).toHaveAttribute("data-background-backend", "video");
    await expect(first.terminal).toHaveCSS("color", "rgb(234, 247, 255)");
    await expect(second.terminal).toHaveCSS("color", "rgb(255, 241, 232)");
    expect(Number(await first.terminal.getAttribute("data-scrollback-count"))).toBe(
      scrollbackBefore,
    );

    await page.waitForTimeout(200);
    const firstAfter = (await first.terminal.textContent()) ?? "";
    const secondAfter = (await second.terminal.textContent()) ?? "";
    expect(lastDimensions(firstAfter)).toBe(lastDimensions(firstBefore));
    expect(lastDimensions(secondAfter)).toBe(lastDimensions(secondBefore));
    expect(resizeReports(firstAfter)).toBe(resizeReports(firstBefore));
    expect(resizeReports(secondAfter)).toBe(resizeReports(secondBefore));

    await sendCommand(page, first.input, "identity");
    await sendCommand(secondPage, second.input, "identity");
    await expect(first.terminal).toContainText(`PTY_PID:${firstPid}`);
    await expect(second.terminal).toContainText(`PTY_PID:${secondPid}`);
    await sendCommand(page, first.input, "truecolor");
    const coloredRow = first.terminal.locator(".terminal-row", {
      hasText: "RGB_SEMICOLON",
    });
    await expect(coloredRow).toHaveCount(1);
    expect(await terminalTextStyle(coloredRow, "RGB_SEMICOLON")).toEqual({
      backgroundColor: "rgb(233, 144, 169)",
      opacity: "1",
    });
    const layers = await page.locator(".terminal").evaluate((root) => {
      const background = root.querySelector<HTMLElement>(".terminal-background");
      const screen = root.querySelector<HTMLElement>(".terminal-screen");
      return {
        backgroundPointerEvents:
          background === null ? "" : getComputedStyle(background).pointerEvents,
        backgroundZ: background === null ? "" : getComputedStyle(background).zIndex,
        screenZ: screen === null ? "" : getComputedStyle(screen).zIndex,
      };
    });
    expect(layers).toEqual({
      backgroundPointerEvents: "none",
      backgroundZ: "0",
      screenZ: "1",
    });

    await first.terminal.hover();
    await page.mouse.wheel(0, -180);
    await expect
      .poll(async () =>
        Number(await first.terminal.getAttribute("data-scrollback-offset")),
      )
      .toBeGreaterThan(0);
    await sendCommand(page, first.input, "ping");
    await expect(first.terminal).toHaveAttribute("data-scrollback-offset", "0");
    await expect(first.terminal).toContainText("PTY_RESPONSE:pong");
    await sendCommand(secondPage, second.input, "ping");
    await expect(second.terminal).toContainText("PTY_RESPONSE:pong");
    await secondPage.close();
  });

  test("binds preferences to the exact PTY, survives gateway replacement, and defaults a new session", async ({
    context,
    page,
  }) => {
    await installProfileFixtures();
    await writeConfig(basicProfilesConfig());
    const terminal = await openTerminal(page, "/?debug=1");
    const pid = await identity(page, terminal);
    await selectProfile(terminal, "photo");
    const stored = await appearancePreference(page);
    expect(stored).toMatchObject({ version: 1, profileId: "photo" });
    expect(stored.sessionId).toMatch(/^[a-f0-9]{32}$/u);
    expect(
      await page.evaluate(() => {
        const serialized = window.sessionStorage.getItem("browser-tty.session");
        if (serialized === null) throw new Error("PTY credentials are missing");
        return (JSON.parse(serialized) as { readonly sessionId: string }).sessionId;
      }),
    ).toBe(stored.sessionId);

    const restart = await page.request.post("/__browser_tty_e2e/restart");
    expect(restart.status()).toBe(202);
    await expect(page.getByTestId("connection-status")).toContainText(
      /^Reconnecting/i,
      { timeout: 15_000 },
    );
    await expect(page.getByTestId("connection-status")).toContainText(
      /^Connected/i,
      { timeout: 15_000 },
    );
    await expect(terminal.shell).toHaveAttribute("data-appearance-profile", "photo");
    await sendCommand(page, terminal.input, "identity");
    await expect(terminal.terminal).toContainText(`PTY_PID:${pid}`);
    expect(await appearancePreference(page)).toEqual(stored);

    const newPage = await newPageWithStalePreference(context, stored);
    const fresh = await openTerminal(newPage);
    await expect(fresh.shell).toHaveAttribute("data-appearance-profile", "default");
    const freshStored = await appearancePreference(newPage);
    expect(freshStored).toMatchObject({ version: 1, profileId: "default" });
    expect(freshStored.sessionId).not.toBe(stored.sessionId);
    const freshPid = await identity(newPage, fresh);
    expect(freshPid).not.toBe(pid);
    await newPage.close();
  });

  test("retains an active ID on v2 reload, keeps the complete last-good catalog, and announces removal fallback", async ({
    page,
    request,
  }) => {
    const imagePath = await installProfileFixtures();
    await writeConfig(basicProfilesConfig());
    const terminal = await openTerminal(page);
    await selectProfile(terminal, "photo");
    const firstRevision = await terminal.shell.getAttribute(
      "data-appearance-revision",
    );
    if (firstRevision === null) throw new Error("Initial catalog was not applied");

    const updatedConfig = basicProfilesConfig({
      imageLabel: "Ocean Updated",
      imageShade: 0.37,
    });
    await writeConfig(updatedConfig);
    const updatedRevision = await waitForNewRevision(terminal.shell, firstRevision);
    await expect(terminal.shell).toHaveAttribute("data-appearance-profile", "photo");
    await expect(terminal.profileSelect.locator('option[value="photo"]')).toHaveText(
      "Ocean Updated",
    );
    await expect(page.locator(".terminal-background-shade")).toHaveCSS(
      "opacity",
      "0.37",
    );

    await writeConfig("version = [ invalid TOML\n");
    await page.waitForTimeout(500);
    expect((await readCatalog(request)).revision).toBe(updatedRevision);
    await expect(terminal.shell).toHaveAttribute(
      "data-appearance-revision",
      updatedRevision,
    );

    await writeConfig(
      basicProfilesConfig({
        imageLabel: "Ocean Updated",
        imagePreset: "missing-profile-background",
        imageShade: 0.37,
      }),
    );
    await page.waitForTimeout(500);
    expect((await readCatalog(request)).revision).toBe(updatedRevision);
    await expect(terminal.shell).toHaveAttribute("data-appearance-profile", "photo");

    await writeConfig(updatedConfig);
    await page.waitForTimeout(500);
    await atomicWrite(imagePath, oversizedPngHeader());
    await page.waitForTimeout(500);
    expect((await readCatalog(request)).revision).toBe(updatedRevision);
    await expect(terminal.source.locator("img")).toHaveCount(1);
    await expect(terminal.shell).toHaveAttribute("data-appearance-profile", "photo");
    const retained = await readCatalog(request);
    const retainedPhoto = retained.profiles.find(({ id }) => id === "photo");
    if (retainedPhoto?.background.kind !== "image") {
      throw new Error("The retained catalog lost its image profile");
    }
    expect(await (await request.get(retainedPhoto.background.url)).body()).toEqual(
      E2E_BACKGROUND_PNG,
    );

    await atomicWrite(imagePath, E2E_BACKGROUND_PNG);
    await writeConfig(basicProfilesConfig({ includeImage: false }));
    const removedRevision = await waitForNewRevision(
      terminal.shell,
      updatedRevision,
    );
    expect(removedRevision).not.toBe(updatedRevision);
    await expect(terminal.shell).toHaveAttribute("data-appearance-profile", "default");
    await expect(terminal.profileSelect).toHaveValue("default");
    await expect(terminal.profileSelect.locator('option[value="photo"]')).toHaveCount(0);
    await expect(terminal.profileStatus).toContainText(
      "Ocean Updated is no longer available. Switched to Default.",
    );
    await sendCommand(page, terminal.input, "ping");
    await expect(terminal.terminal).toContainText("PTY_RESPONSE:pong");
  });

  test("switches among native and bounded procedural renderers with deterministic fallback and lifecycle behavior", async ({
    page,
    request,
  }) => {
    await installProfileFixtures();
    await writeConfig(rendererProfilesConfig());
    const catalog = await waitForCatalogProfiles(request, [
      "canvas",
      "gpu",
      "image",
      "solid",
      "video",
      "webgl",
    ]);
    expect(
      Object.fromEntries(
        catalog.profiles.map(({ id, background }) => [
          id,
          background.kind === "procedural"
            ? { backend: background.backend, preset: background.preset }
            : { kind: background.kind },
        ]),
      ),
    ).toMatchObject({
      canvas: { backend: "canvas2d", preset: "aurora-canvas2d" },
      gpu: { backend: "webgpu", preset: "aurora-webgpu" },
      image: { kind: "image" },
      solid: { kind: "solid" },
      video: { kind: "video" },
      webgl: { backend: "webgl2", preset: "aurora-webgl2" },
    });

    const imageBackground = catalog.profiles.find(({ id }) => id === "image")
      ?.background;
    if (imageBackground?.kind !== "image") {
      throw new Error("The renderer catalog has no image profile");
    }
    let imageRequested = false;
    let releaseImage!: () => void;
    const imageGate = new Promise<void>((resolve) => {
      releaseImage = resolve;
    });
    await page.route(
      (url) => url.pathname === imageBackground.url,
      async (route) => {
        imageRequested = true;
        await imageGate;
        await route.continue().catch(() => undefined);
      },
    );

    await installCanvasInstrumentation(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 2_500, height: 1_800 });
    const terminal = await openTerminal(page);
    await expect(terminal.source).toHaveAttribute("data-background-backend", "solid");

    try {
      await terminal.profileSelect.focus();
      await terminal.profileSelect.selectOption("image");
      await expect.poll(() => imageRequested).toBe(true);
      await expect(terminal.profileSelect).toBeFocused();
      await expect(terminal.profileSelect).toBeEnabled();
      await expect(terminal.profileSelect).toHaveAttribute("aria-busy", "true");
      await terminal.profileSelect.selectOption("canvas");
      await expect(terminal.profileSelect).toBeFocused();
      await expect(terminal.shell).toHaveAttribute(
        "data-appearance-profile",
        "canvas",
      );
      await expect(terminal.source).toHaveAttribute(
        "data-background-backend",
        "canvas2d",
      );
      await expect(terminal.source).toHaveJSProperty("childElementCount", 1);
    } finally {
      releaseImage();
      await page.unrouteAll({ behavior: "wait" });
    }

    await selectProfile(terminal, "image");
    await expect(terminal.source).toHaveAttribute("data-background-backend", "image");
    await expect(terminal.source.locator("img")).toHaveCount(1);
    await expect
      .poll(() =>
        terminal.source
          .locator("img")
          .evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBe(8);

    await selectProfile(terminal, "video");
    await expect(terminal.source).toHaveAttribute("data-background-backend", "video");
    await expect(terminal.source.locator("video")).toHaveCount(1);
    await expect
      .poll(() =>
        terminal.source
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.paused),
      )
      .toBe(true);

    const liveVideo = terminal.source.locator("video");
    await liveVideo.evaluate((video, oversizedDimension) => {
      Object.defineProperty(video, "videoWidth", {
        configurable: true,
        value: oversizedDimension,
      });
      video.dispatchEvent(new Event("resize"));
    }, MAX_BACKGROUND_MEDIA_DIMENSION + 1);
    await expect(terminal.source).toHaveAttribute("data-background-backend", "solid");
    await expect(terminal.source).toHaveJSProperty("childElementCount", 1);
    await expect(terminal.source.locator(".terminal-background-solid")).toHaveCSS(
      "background-color",
      "rgb(16, 36, 56)",
    );
    await sendCommand(page, terminal.input, "echo VIDEO_DIMENSION_FALLBACK_OK");
    await expect(terminal.terminal).toContainText(
      "PTY_ECHO:VIDEO_DIMENSION_FALLBACK_OK",
    );

    await selectProfile(terminal, "solid");
    await selectProfile(terminal, "video");
    await expect(terminal.source).toHaveAttribute("data-background-backend", "video");
    await expect(terminal.source.locator("video")).toHaveCount(1);
    await terminal.source.locator("video").dispatchEvent("error");
    await expect(terminal.source).toHaveAttribute("data-background-backend", "solid");
    await expect(terminal.source).toHaveJSProperty("childElementCount", 1);
    await expect(terminal.source.locator(".terminal-background-solid")).toHaveCSS(
      "background-color",
      "rgb(16, 36, 56)",
    );
    await sendCommand(page, terminal.input, "echo VIDEO_ERROR_FALLBACK_OK");
    await expect(terminal.terminal).toContainText(
      "PTY_ECHO:VIDEO_ERROR_FALLBACK_OK",
    );

    await selectProfile(terminal, "canvas");
    await expect(terminal.source).toHaveAttribute("data-background-backend", "canvas2d");
    const canvas = terminal.source.locator("canvas");
    const canvasSize = await canvas.evaluate((element) => ({
      height: element.height,
      pixels: element.width * element.height,
      width: element.width,
    }));
    expect(canvasSize.pixels).toBeLessThanOrEqual(MAX_BACKGROUND_PIXELS);
    expect(canvasSize.width).toBeLessThanOrEqual(4_096);
    expect(canvasSize.height).toBeLessThanOrEqual(4_096);

    await page.waitForTimeout(250);
    const reducedDraws = await page.evaluate(
      () => window.__profileCanvasDrawDebug?.draws.length ?? 0,
    );
    await page.waitForTimeout(500);
    expect(
      await page.evaluate(
        (baseline) =>
          (window.__profileCanvasDrawDebug?.draws.length ?? 0) - baseline,
        reducedDraws,
      ),
    ).toBe(0);

    await page.emulateMedia({ reducedMotion: "no-preference" });
    const movingStart = await page.evaluate(
      () => window.__profileCanvasDrawDebug?.draws.length ?? 0,
    );
    await page.waitForTimeout(650);
    expect(
      await page.evaluate(
        (baseline) =>
          (window.__profileCanvasDrawDebug?.draws.length ?? 0) - baseline,
        movingStart,
      ),
    ).toBeGreaterThanOrEqual(2);

    await setTestVisibility(page, "hidden");
    await page.waitForTimeout(200);
    const hiddenStart = await page.evaluate(
      () => window.__profileCanvasDrawDebug?.draws.length ?? 0,
    );
    await page.waitForTimeout(500);
    expect(
      await page.evaluate(
        (baseline) =>
          (window.__profileCanvasDrawDebug?.draws.length ?? 0) - baseline,
        hiddenStart,
      ),
    ).toBe(0);
    await setTestVisibility(page, "visible");

    await dispatchPageTransition(page, "pagehide", true);
    await page.waitForTimeout(200);
    const frozenStart = await page.evaluate(
      () => window.__profileCanvasDrawDebug?.draws.length ?? 0,
    );
    await page.waitForTimeout(500);
    expect(
      await page.evaluate(
        (baseline) =>
          (window.__profileCanvasDrawDebug?.draws.length ?? 0) - baseline,
        frozenStart,
      ),
    ).toBe(0);
    await dispatchPageTransition(page, "pageshow", true);
    await expect
      .poll(() =>
        page.evaluate(
          (baseline) =>
            (window.__profileCanvasDrawDebug?.draws.length ?? 0) > baseline,
          frozenStart,
        ),
      )
      .toBe(true);

    await selectProfile(terminal, "webgl");
    await expect(terminal.source).toHaveAttribute(
      "data-background-backend",
      /^(?:webgl2|canvas2d)$/u,
    );
    if (
      (await terminal.source.getAttribute("data-background-backend")) ===
      "webgl2"
    ) {
      const retainedCanvas = await terminal.source.locator("canvas").elementHandle();
      if (retainedCanvas === null) {
        throw new Error("The active WebGL2 profile has no canvas");
      }
      const loss = await retainedCanvas.evaluate(async (canvas) => {
        const context = canvas.getContext("webgl2");
        const extension = context?.getExtension("WEBGL_lose_context");
        if (extension === null || extension === undefined) {
          return { defaultPrevented: false, requested: false };
        }
        const defaultPrevented = new Promise<boolean>((resolve) => {
          canvas.addEventListener(
            "webglcontextlost",
            (event) => resolve(event.defaultPrevented),
            { once: true },
          );
        });
        extension.loseContext();
        return {
          defaultPrevented: await defaultPrevented,
          requested: true,
        };
      });
      expect(loss).toEqual({ defaultPrevented: false, requested: true });
      await expect
        .poll(() => terminal.source.getAttribute("data-background-backend"))
        .toMatch(/^(?:canvas2d|solid)$/u);
      await expect(terminal.source).toHaveJSProperty("childElementCount", 1);
      expect(await retainedCanvas.evaluate((canvas) => canvas.isConnected)).toBe(
        false,
      );

      const restorationExposed = await retainedCanvas.evaluate((canvas) => {
        const context = canvas.getContext("webgl2");
        const extension = context?.getExtension("WEBGL_lose_context");
        if (extension === null || extension === undefined) return false;
        extension.restoreContext();
        return true;
      });
      if (restorationExposed) await page.waitForTimeout(250);
      expect(await retainedCanvas.evaluate((canvas) => canvas.isConnected)).toBe(
        false,
      );
      await expect(terminal.source).toHaveAttribute(
        "data-background-backend",
        /^(?:canvas2d|solid)$/u,
      );
      await expect(terminal.source).toHaveJSProperty("childElementCount", 1);
      await sendCommand(page, terminal.input, "echo WEBGL_LOSS_FALLBACK_OK");
      await expect(terminal.terminal).toContainText(
        "PTY_ECHO:WEBGL_LOSS_FALLBACK_OK",
      );
    }
    await selectProfile(terminal, "gpu");
    await expect(terminal.source).toHaveAttribute(
      "data-background-backend",
      /^(?:webgpu|webgl2|canvas2d|solid)$/u,
    );

    await dispatchPageTransition(page, "pagehide", false);
    await expect(terminal.source).toHaveJSProperty("childElementCount", 0);
  });

  test("compiles and submits the exact built-in WebGPU pipeline, then follows device-loss fallback", async ({
    page,
  }) => {
    await installProfileFixtures();
    await writeConfig(rendererProfilesConfig());
    const terminal = await openTerminal(page);
    const probe = await probeBuiltInWebGpu(page);

    expect(probe).toMatchObject({
      adapter: true,
      compilationErrors: [],
      device: true,
      gpu: true,
    });
    // SwiftShader-backed Nix Chromium versions vary: some create and submit
    // the pipeline, while others lose the device during that same operation.
    // A device loss is acceptable only because the application must then
    // descend through its renderer fallback chain.
    expect(probe.pipeline || probe.deviceLost).toBe(true);
    expect(probe.submitted || probe.deviceLost).toBe(true);

    await destroyNextWebGpuDevice(page);
    await selectProfile(terminal, "gpu");
    await expect
      .poll(() => terminal.source.getAttribute("data-background-backend"))
      .toMatch(/^(?:webgl2|canvas2d|solid)$/u);
    await expect(terminal.source).toHaveJSProperty("childElementCount", 1);
    await sendCommand(page, terminal.input, "ping");
    await expect(terminal.terminal).toContainText("PTY_RESPONSE:pong");
  });
});
