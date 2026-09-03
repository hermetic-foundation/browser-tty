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
import { MAX_BACKGROUND_MEDIA_DIMENSION } from "../src/appearance/background-engine.js";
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

interface ShortcutObservation {
  readonly altKey: boolean;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly defaultPrevented: boolean;
  readonly shiftKey: boolean;
}

declare global {
  interface Window {
    __profileShortcutObservations?: ShortcutObservation[];
    __profileProgramDisposals?: number;
    __profileProgramMotion?: boolean[];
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
  const response = await request.get("/api/v2/appearance/catalog", {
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

const CANVAS_PROGRAM = `
globalThis.__browserTtyProgramRealm = "sandbox";

export default function ({ canvas, context, backend, theme }) {
  if (backend !== "canvas2d" || typeof context.fillRect !== "function") {
    throw new Error("Canvas2D was not supplied to the profile program.");
  }
  if (!Object.isFrozen(theme) || !Object.isFrozen(theme.palette)) {
    throw new Error("Theme input must be immutable.");
  }
  let motionAllowed;
  return {
    resize(size) {
      if (canvas.width !== size.width || canvas.height !== size.height) {
        throw new Error("The bounded canvas size was not applied first.");
      }
    },
    frame({ time }) {
      if (motionAllowed === undefined) {
        throw new Error("The initial motion state was not supplied before frame zero.");
      }
      context.fillStyle = theme.background;
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = theme.palette[4];
      context.fillRect(
        Math.floor((Math.sin(motionAllowed ? time : 0) + 1) * canvas.width / 4),
        0,
        Math.max(1, Math.floor(canvas.width / 8)),
        canvas.height,
      );
    },
    motion({ allowed }) {
      if (typeof allowed !== "boolean") throw new Error("Invalid motion state.");
      motionAllowed = allowed;
      parent.postMessage({ type: "browser-tty-e2e-motion", allowed }, "*");
    },
    async dispose() {
      await new Promise((resolve) => setTimeout(resolve, 50));
      parent.postMessage({ type: "browser-tty-e2e-dispose" }, "*");
    },
  };
}
`;

const WEBGL_PROGRAM = `
export default function ({ canvas, context, backend, theme }) {
  if (backend !== "webgl2" || typeof context.clear !== "function") {
    throw new Error("WebGL2 was not supplied to the profile program.");
  }
  return {
    frame({ time }) {
      context.viewport(0, 0, canvas.width, canvas.height);
      context.clearColor((Math.sin(time) + 1) / 4, 0.12, 0.3, 1);
      context.clear(context.COLOR_BUFFER_BIT);
    },
  };
}
`;

const WEBGPU_PROGRAM = `
export default async function ({ canvas, context, backend }) {
  if (backend !== "webgpu" || navigator.gpu === undefined) {
    throw new Error("WebGPU is unavailable in the profile sandbox.");
  }
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "low-power" });
  if (adapter === null) throw new Error("A WebGPU adapter is unavailable.");
  const device = await adapter.requestDevice({ requiredFeatures: [], requiredLimits: {} });
  const format = navigator.gpu.getPreferredCanvasFormat();
  const configure = () => context.configure({
    alphaMode: "opaque",
    device,
    format,
  });
  configure();
  return {
    resize() {
      configure();
    },
    frame({ time }) {
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [{
          clearValue: { r: 0.04, g: (Math.sin(time) + 1) / 8, b: 0.2, a: 1 },
          loadOp: "clear",
          storeOp: "store",
          view: context.getCurrentTexture().createView(),
        }],
      });
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
    dispose() {
      context.unconfigure?.();
      device.destroy();
    },
  };
}
`;

const SANDBOX_PROBE_PROGRAM = `
export default async function ({ canvas, context }) {
  if (location.origin !== "null") {
    throw new Error("The program did not receive an opaque origin.");
  }
  const outboundGlobals = [
    "fetch",
    "WebSocket",
    "EventSource",
    "XMLHttpRequest",
    "WebTransport",
    "Worker",
    "SharedWorker",
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
  ];
  if (outboundGlobals.some((name) => globalThis[name] !== undefined)) {
    throw new Error("A common outbound browser API was left enabled.");
  }
  let parentBlocked = false;
  try {
    void parent.document.body;
  } catch {
    parentBlocked = true;
  }
  let storageBlocked = false;
  try {
    void sessionStorage.length;
  } catch {
    storageBlocked = true;
  }
  let networkBlocked = false;
  try {
    await fetch("/");
  } catch {
    networkBlocked = true;
  }
  if (!parentBlocked || !storageBlocked || !networkBlocked) {
    throw new Error("The programmable background escaped its sandbox policy.");
  }
  return {
    frame() {
      context.fillStyle = "#123456";
      context.fillRect(0, 0, canvas.width, canvas.height);
    },
  };
}
`;

const NAVIGATION_PROBE_PROGRAM = `
export default function ({ canvas, context }) {
  let navigationScheduled = false;
  return {
    frame() {
      context.fillStyle = "#234567";
      context.fillRect(0, 0, canvas.width, canvas.height);
      if (navigationScheduled) return;
      navigationScheduled = true;
      setTimeout(() => {
        location.href = "https://example.invalid/browser-tty-program-navigation";
      }, 500);
    },
  };
}
`;

function programTable(
  profile: string,
  backend: "canvas2d" | "webgl2" | "webgpu",
  code: string,
): string {
  return `[appearance.profiles.${profile}.background.program]
backend = "${backend}"
code = ${JSON.stringify(code)}`;
}

function rendererProfilesConfig(): string {
  return `version = 3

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
fps = 8
render_scale = 1.0

${programTable("canvas", "canvas2d", CANVAS_PROGRAM)}

[appearance.profiles.gpu]
label = "WebGPU"

[appearance.profiles.gpu.background]
fps = 8
render_scale = 1.0

${programTable("gpu", "webgpu", WEBGPU_PROGRAM)}

[appearance.profiles.image]
label = "Image"

[appearance.profiles.image.background]
preset = "e2e-profiles-image"
shade = 0.22

[appearance.profiles.navigation]
label = "Navigation Probe"

[appearance.profiles.navigation.background]
fps = 8
render_scale = 1.0

${programTable("navigation", "canvas2d", NAVIGATION_PROBE_PROGRAM)}

[appearance.profiles.sandbox]
label = "Sandbox Probe"

[appearance.profiles.sandbox.background]
fps = 8
render_scale = 1.0

${programTable("sandbox", "canvas2d", SANDBOX_PROBE_PROGRAM)}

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
fps = 8
render_scale = 1.0

${programTable("webgl", "webgl2", WEBGL_PROGRAM)}
`;
}

function singleProgramConfig(
  code: string,
  backend: "canvas2d" | "webgl2" | "webgpu" = "canvas2d",
): string {
  return `version = 3

[appearance]
default_profile = "program"
theme = "default"

[appearance.background]
preset = "solid"
shade = 0.4
fps = 12
render_scale = 0.75

[appearance.profiles.program]
label = "Program"

[appearance.profiles.program.background]
shade = 0.2

${programTable("program", backend, code)}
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

async function installProfileVisibilityEmulation(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const nativeVisibility = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "visibilityState",
    );
    window.__profileTestVisibility = "visible";
    window.__profileProgramDisposals = 0;
    window.__profileProgramMotion = [];
    window.addEventListener("message", (event) => {
      if (event.origin !== "null" || typeof event.data !== "object") return;
      if (event.data?.type === "browser-tty-e2e-dispose") {
        window.__profileProgramDisposals =
          (window.__profileProgramDisposals ?? 0) + 1;
      } else if (
        event.data?.type === "browser-tty-e2e-motion" &&
        typeof event.data.allowed === "boolean"
      ) {
        window.__profileProgramMotion?.push(event.data.allowed);
      }
    });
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
    const contextMenu = page.getByTestId("terminal-context-menu");
    const contextMenuProfilePicker = contextMenu.getByRole("menuitem", {
      name: "Choose appearance profile…",
    });
    await expect(control).toBeVisible();
    await expect(terminal.profileSelect).toBeEnabled();
    await expect(terminal.profileSelect).toHaveValue("default");
    await expect(terminal.profileSelect.locator("option")).toHaveCount(1);
    await expect(terminal.profileSelect.locator("option")).toHaveText("Default");
    await terminal.profileSelect.evaluate((element) => {
      const select = element as HTMLSelectElement & { showPicker?: () => void };
      Object.defineProperty(select, "showPicker", {
        configurable: true,
        value: () => {
          select.dataset.testPickerOpened = String(
            Number(select.dataset.testPickerOpened ?? "0") + 1,
          );
          select.dataset.testPickerFocused = String(
            document.activeElement === select,
          );
        },
      });
    });
    await terminal.terminal.click({
      button: "right",
      position: { x: 80, y: 80 },
    });
    await expect(contextMenu).toBeVisible();
    await expect(contextMenu).toHaveAttribute("aria-label", "Terminal actions");
    await expect(contextMenuProfilePicker).toBeEnabled();
    await contextMenuProfilePicker.click();
    await expect(contextMenu).toBeHidden();
    await expect(terminal.profileSelect).toBeFocused();
    await expect(terminal.profileSelect).toHaveAttribute(
      "data-test-picker-opened",
      "1",
    );
    await expect(terminal.profileSelect).toHaveAttribute(
      "data-test-picker-focused",
      "true",
    );
    await page.keyboard.press("Escape");
    await expect(terminal.input).toBeFocused();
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
      version: 2,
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

    await terminal.input.focus();
    const beforeContextMenuPicker = inputFrames.length;
    await terminal.terminal.click({
      button: "right",
      position: { x: 80, y: 80 },
    });
    await expect(contextMenuProfilePicker).toBeEnabled();
    await contextMenuProfilePicker.click();
    await expect(contextMenu).toBeHidden();
    await expect(terminal.profileSelect).toBeFocused();
    await expect(terminal.profileSelect).toHaveAttribute(
      "data-test-picker-opened",
      "2",
    );
    await expect(terminal.profileSelect).toHaveAttribute(
      "data-test-picker-focused",
      "true",
    );
    await page.waitForTimeout(50);
    expect(inputFrames.slice(beforeContextMenuPicker)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(terminal.input).toBeFocused();

    const beforeKeyboardContextMenuPicker = inputFrames.length;
    await page.keyboard.press("Shift+F10");
    await expect(contextMenu).toBeVisible();
    await contextMenuProfilePicker.focus();
    await page.keyboard.press("Enter");
    await expect(contextMenu).toBeHidden();
    await expect(terminal.profileSelect).toBeFocused();
    await expect(terminal.profileSelect).toHaveAttribute(
      "data-test-picker-opened",
      "3",
    );
    await page.waitForTimeout(50);
    expect(inputFrames.slice(beforeKeyboardContextMenuPicker)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(terminal.input).toBeFocused();

    await observeProfileShortcut(page);
    await terminal.input.focus();
    const beforeBrowserShortcut = inputFrames.length;
    await page.keyboard.press("Control+Alt+Shift+A");
    await expect(terminal.profileSelect).toBeFocused();
    await expect(terminal.profileSelect).toHaveAttribute(
      "data-test-picker-opened",
      "4",
    );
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
    await expect(terminal.terminal).toHaveAttribute(
      "data-keyboard-mode",
      "passthrough",
    );
    await expect(page.getByTestId("passthrough-toggle")).toHaveAccessibleName(
      "Exit terminal passthrough mode",
    );
    await expect(terminal.input).toBeFocused();
    const beforePassthroughShortcut = inputFrames.length;
    await page.keyboard.press("Control+Alt+Shift+A");
    await expect(terminal.input).toBeFocused();
    await expect
      .poll(() => inputFrames.length)
      .toBeGreaterThan(beforePassthroughShortcut);
    await page.keyboard.press("Control+Alt+Shift+P");
    await expect(terminal.terminal).toHaveAttribute(
      "data-keyboard-mode",
      "browser",
    );
    await expect(page.getByTestId("passthrough-toggle")).toHaveAccessibleName(
      "Enter terminal passthrough mode",
    );

    const profileRevision = await terminal.shell.getAttribute(
      "data-appearance-revision",
    );
    if (profileRevision === null) {
      throw new Error("The multi-profile revision was not applied");
    }
    await terminal.terminal.click({
      button: "right",
      position: { x: 80, y: 80 },
    });
    await expect(contextMenuProfilePicker).toBeEnabled();
    await writeConfig(DEFAULT_CONFIG);
    await waitForCatalogProfiles(request, ["default"]);
    await waitForNewRevision(terminal.shell, profileRevision);
    await expect(control).toBeVisible();
    await expect(terminal.profileSelect).toBeEnabled();
    await expect(terminal.profileSelect).toHaveValue("default");
    await expect(terminal.profileSelect.locator("option")).toHaveCount(1);
    await expect(contextMenuProfilePicker).toBeEnabled();
    const beforeSingleProfilePicker = inputFrames.length;
    await contextMenuProfilePicker.click();
    await expect(contextMenu).toBeHidden();
    await expect(terminal.profileSelect).toBeFocused();
    await expect(terminal.profileSelect).toHaveAttribute(
      "data-test-picker-opened",
      "5",
    );
    await page.waitForTimeout(50);
    expect(inputFrames.slice(beforeSingleProfilePicker)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(terminal.input).toBeFocused();
  });

  test("matches native controls to themes and keeps the single-profile picker available", async ({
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
    await expect(control).toBeVisible();
    await expect(terminal.profileSelect).toBeEnabled();
    await expect(terminal.profileSelect).toHaveValue("default");
    await expect(terminal.profileSelect).toBeFocused();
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

  test("executes configured Canvas2D, WebGL2, and WebGPU modules in an opaque bounded sandbox", async ({
    page,
    request,
  }) => {
    await installProfileFixtures();
    await writeConfig(rendererProfilesConfig());
    let sandboxNavigationRequested = false;
    await page.route("https://example.invalid/**", async (route) => {
      sandboxNavigationRequested = true;
      await route.abort();
    });
    const documentResponse = await request.get("/", {
      headers: { Accept: "text/html" },
    });
    expect(documentResponse.headers()["content-security-policy"]).toBe(
      "frame-src 'none'",
    );
    const catalog = await waitForCatalogProfiles(request, [
      "canvas",
      "gpu",
      "image",
      "navigation",
      "sandbox",
      "solid",
      "video",
      "webgl",
    ]);
    expect(catalog.version).toBe(2);
    const legacyResponse = await request.get("/api/v1/appearance/catalog", {
      headers: { Accept: "application/json" },
    });
    expect(legacyResponse.ok()).toBe(true);
    const legacyCatalog = (await legacyResponse.json()) as {
      readonly version: number;
      readonly profiles: readonly {
        readonly id: string;
        readonly background: { readonly kind: string; readonly code?: string };
      }[];
    };
    expect(legacyCatalog.version).toBe(1);
    expect(
      legacyCatalog.profiles.find(({ id }) => id === "canvas")?.background,
    ).toMatchObject({ kind: "solid" });
    expect(JSON.stringify(legacyCatalog)).not.toContain(CANVAS_PROGRAM);
    expect(
      Object.fromEntries(
        catalog.profiles.map(({ id, background }) => [
          id,
          background.kind === "program"
            ? {
                backend: background.backend,
                code: background.code,
                fps: background.fps,
                kind: background.kind,
                preset: background.preset,
                renderScale: background.renderScale,
              }
            : { kind: background.kind },
        ]),
      ),
    ).toMatchObject({
      canvas: {
        backend: "canvas2d",
        code: CANVAS_PROGRAM,
        fps: 8,
        kind: "program",
        preset: "canvas",
        renderScale: 1,
      },
      gpu: {
        backend: "webgpu",
        code: WEBGPU_PROGRAM,
        kind: "program",
        preset: "gpu",
      },
      image: { kind: "image" },
      navigation: {
        backend: "canvas2d",
        code: NAVIGATION_PROBE_PROGRAM,
        kind: "program",
        preset: "navigation",
      },
      sandbox: {
        backend: "canvas2d",
        code: SANDBOX_PROBE_PROGRAM,
        kind: "program",
        preset: "sandbox",
      },
      solid: { kind: "solid" },
      video: { kind: "video" },
      webgl: {
        backend: "webgl2",
        code: WEBGL_PROGRAM,
        kind: "program",
        preset: "webgl",
      },
    });

    await installProfileVisibilityEmulation(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 2_500, height: 1_800 });
    const terminal = await openTerminal(page);
    await expect(terminal.source).toHaveAttribute("data-background-backend", "solid");

    await selectProfile(terminal, "canvas");
    await expect(terminal.source).toHaveAttribute(
      "data-background-backend",
      "canvas2d",
    );
    const frame = terminal.source.locator("iframe.terminal-background-program");
    await expect(frame).toHaveCount(1);
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    await expect(frame).toHaveAttribute("allow", "webgpu");
    await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    await expect(frame).not.toHaveAttribute("data-background-stage", /.+/u);
    await expect
      .poll(() => page.evaluate(() => window.__profileProgramMotion ?? []))
      .toContain(false);
    expect(
      await page.evaluate(() =>
        Reflect.has(globalThis, "__browserTtyProgramRealm"),
      ),
    ).toBe(false);

    const initialSize = await frame.evaluate((element) => {
      const width = Number((element as HTMLElement).dataset.backgroundWidth);
      const height = Number((element as HTMLElement).dataset.backgroundHeight);
      return { height, pixels: width * height, width };
    });
    expect(initialSize.width).toBeLessThanOrEqual(4_096);
    expect(initialSize.height).toBeLessThanOrEqual(4_096);
    expect(initialSize.pixels).toBeLessThanOrEqual(MAX_BACKGROUND_PIXELS);

    await page.waitForTimeout(250);
    const reducedFrame = Number(
      await frame.getAttribute("data-background-frame"),
    );
    await page.waitForTimeout(500);
    expect(Number(await frame.getAttribute("data-background-frame"))).toBe(
      reducedFrame,
    );

    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect
      .poll(async () =>
        Number(await frame.getAttribute("data-background-frame")),
      )
      .toBeGreaterThan(reducedFrame);
    const movingFrame = Number(
      await frame.getAttribute("data-background-frame"),
    );

    await setTestVisibility(page, "hidden");
    await page.waitForTimeout(200);
    const hiddenFrame = Number(
      await frame.getAttribute("data-background-frame"),
    );
    await page.waitForTimeout(500);
    expect(Number(await frame.getAttribute("data-background-frame"))).toBe(
      hiddenFrame,
    );
    await setTestVisibility(page, "visible");
    await expect
      .poll(async () =>
        Number(await frame.getAttribute("data-background-frame")),
      )
      .toBeGreaterThan(Math.max(movingFrame, hiddenFrame));

    await dispatchPageTransition(page, "pagehide", true);
    await page.waitForTimeout(200);
    const frozenFrame = Number(
      await frame.getAttribute("data-background-frame"),
    );
    await page.waitForTimeout(500);
    expect(Number(await frame.getAttribute("data-background-frame"))).toBe(
      frozenFrame,
    );
    await dispatchPageTransition(page, "pageshow", true);
    await expect
      .poll(async () =>
        Number(await frame.getAttribute("data-background-frame")),
      )
      .toBeGreaterThan(frozenFrame);

    await selectProfile(terminal, "sandbox");
    await expect(terminal.source).toHaveAttribute(
      "data-background-backend",
      "canvas2d",
    );
    await expect(
      terminal.source.locator("iframe.terminal-background-program"),
    ).toHaveCount(1);
    await expect
      .poll(() => page.evaluate(() => window.__profileProgramDisposals ?? 0))
      .toBeGreaterThanOrEqual(1);

    await selectProfile(terminal, "navigation");
    await expect(terminal.source).toHaveAttribute(
      "data-background-backend",
      "solid",
    );
    await expect(
      terminal.source.locator("iframe.terminal-background-program"),
    ).toHaveCount(0);
    await expect(terminal.shell).toHaveAttribute(
      "data-appearance-profile",
      "navigation",
    );
    expect(sandboxNavigationRequested).toBe(false);

    await selectProfile(terminal, "webgl");
    await expect(terminal.source).toHaveAttribute(
      "data-background-backend",
      "webgl2",
    );

    await selectProfile(terminal, "gpu");
    await expect(terminal.source).toHaveAttribute(
      "data-background-backend",
      "webgpu",
    );

    await selectProfile(terminal, "image");
    await expect(terminal.source).toHaveAttribute("data-background-backend", "image");
    await selectProfile(terminal, "video");
    await expect(terminal.source).toHaveAttribute("data-background-backend", "video");

    await selectProfile(terminal, "canvas");
    await dispatchPageTransition(page, "pagehide", false);
    await expect(terminal.source).toHaveJSProperty("childElementCount", 0);
  });

  test("keeps the last-good module on preparation failure and falls back after an active program error", async ({
    page,
    request,
  }) => {
    await writeConfig(singleProgramConfig(CANVAS_PROGRAM));
    const terminal = await openTerminal(page);
    await expect(terminal.source).toHaveAttribute(
      "data-background-backend",
      "canvas2d",
    );
    const firstRevision = await terminal.shell.getAttribute(
      "data-appearance-revision",
    );
    if (firstRevision === null) {
      throw new Error("The initial program revision was not applied.");
    }
    const retainedFrame = await terminal.source
      .locator("iframe.terminal-background-program")
      .elementHandle();
    if (retainedFrame === null) {
      throw new Error("The initial program frame was not committed.");
    }

    await writeConfig(
      singleProgramConfig("export default function malformed( {"),
    );
    await expect
      .poll(async () => (await readCatalog(request)).revision)
      .not.toBe(firstRevision);
    const rejectedRevision = (await readCatalog(request)).revision;
    await expect(terminal.profileStatus).toContainText(
      "The previous appearance remains active.",
    );
    await expect(terminal.shell).toHaveAttribute(
      "data-appearance-revision",
      firstRevision,
    );
    expect(
      await retainedFrame.evaluate((element) => element.isConnected),
    ).toBe(true);
    await expect(
      terminal.source.locator("iframe.terminal-background-program"),
    ).toHaveCount(1);

    const failAfterReady = `
export default function ({ canvas, context }) {
  return {
    frame({ frame }) {
      if (frame > 0) throw new Error("configured active failure");
      context.fillStyle = "#abcdef";
      context.fillRect(0, 0, canvas.width, canvas.height);
    },
  };
}
`;
    await writeConfig(singleProgramConfig(failAfterReady));
    await expect
      .poll(async () => (await readCatalog(request)).revision)
      .not.toBe(rejectedRevision);
    const activeFailureRevision = (await readCatalog(request)).revision;
    await expect(terminal.shell).toHaveAttribute(
      "data-appearance-revision",
      activeFailureRevision,
    );
    await expect(terminal.shell).toHaveAttribute(
      "data-appearance-profile",
      "program",
    );
    await expect(terminal.source).toHaveAttribute("data-background-kind", "program");
    await expect(terminal.source).toHaveAttribute(
      "data-background-backend",
      "solid",
    );
    await expect(
      terminal.source.locator("iframe.terminal-background-program"),
    ).toHaveCount(0);
    await expect(terminal.source.locator(".terminal-background-solid")).toHaveCSS(
      "background-color",
      "rgb(11, 14, 20)",
    );
    expect(
      await retainedFrame.evaluate((element) => element.isConnected),
    ).toBe(false);

    await sendCommand(page, terminal.input, "ping");
    await expect(terminal.terminal).toContainText("PTY_RESPONSE:pong");
  });

});
