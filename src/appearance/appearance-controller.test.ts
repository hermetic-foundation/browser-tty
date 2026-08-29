import { describe, expect, it } from "vitest";
import type { AppearanceClientPlatform } from "./appearance-client.js";
import {
  appearanceColorScheme,
  AppearanceController,
  type AppliedAppearance,
} from "./appearance-controller.js";
import type { BackgroundPlatform } from "./background-engine.js";
import type { FontPlatform } from "./font-manager.js";
import {
  APPEARANCE_PROFILE_STORAGE_KEY,
  type AppearanceProfileStorage,
} from "./profile-preference.js";

class FakeStyle {
  public backgroundColor = "";
  public objectFit = "";
  public objectPosition = "";
  public opacity = "";
  public readonly values = new Map<string, string>();
  public setProperty(name: string, value: string): void {
    this.values.set(name, value);
  }
  public getPropertyValue(name: string): string {
    return this.values.get(name) ?? "";
  }
}

class FakeDocument {
  public activeElement: EventTarget | null = null;
  public defaultView = undefined;
  public createElement(tagName: string): HTMLOptionElement {
    if (tagName !== "option") throw new Error(`Unexpected element ${tagName}`);
    return new FakeOption(this) as unknown as HTMLOptionElement;
  }
}

class FakeElement extends EventTarget {
  public parent: FakeHost | undefined;
  public className = "";
  public hidden = false;
  public textContent = "";
  public readonly dataset: Record<string, string> = {};
  public readonly style = new FakeStyle();
  public readonly attributes = new Map<string, string>();
  public constructor(public ownerDocument: FakeDocument) {
    super();
  }
  public remove(): void {
    this.parent?.removeChild(this);
  }
  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  public removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "src" && "src" in this) (this as { src: string }).src = "";
  }
}

class FakeOption extends FakeElement {
  public value = "";
}

class FakeSelect extends FakeElement {
  public disabled = false;
  public value = "";
  public children: FakeOption[] = [];
  public replaceChildren(...nodes: unknown[]): void {
    this.children = nodes as FakeOption[];
  }
}

class FakeMessagePort extends EventTarget {
  public peer: FakeMessagePort | undefined;
  public closed = false;
  public postMessage(message: unknown): void {
    if (this.closed || this.peer?.closed !== false) return;
    const peer = this.peer;
    queueMicrotask(() => {
      if (!peer.closed) peer.dispatchEvent(new MessageEvent("message", { data: message }));
    });
  }
  public close(): void {
    this.closed = true;
  }
  public start(): void {}
}

function fakeMessageChannel(): MessageChannel {
  const port1 = new FakeMessagePort();
  const port2 = new FakeMessagePort();
  port1.peer = port2;
  port2.peer = port1;
  return { port1, port2 } as unknown as MessageChannel;
}

class FakeProgramFrame extends FakeElement {
  public inert = false;
  public referrerPolicy = "";
  public srcdoc = "";
  public tabIndex = 0;
  private bootstrapPort: FakeMessagePort | undefined;

  public readonly contentWindow = {
    postMessage: (
      _message: unknown,
      _targetOrigin: string,
      ports?: readonly Transferable[],
    ) => {
      this.bootstrapPort = ports?.[0] as unknown as FakeMessagePort;
      this.bootstrapPort?.addEventListener("message", (event) => {
        const message = (event as MessageEvent<{ type?: unknown }>).data;
        if (message?.type === "dispose") {
          queueMicrotask(() => this.reply({ type: "disposed" }));
        }
      });
      this.bootstrapPort?.start();
      queueMicrotask(() => this.reply({ type: "ready" }));
    },
  } as unknown as Window;

  public reply(message: Record<string, unknown>): void {
    this.bootstrapPort?.postMessage(message);
  }

  public load(): void {
    this.dispatchEvent(new Event("load"));
  }
}

class FakeHost extends FakeElement {
  public clientHeight = 720;
  public clientWidth = 1_280;
  public children: FakeElement[] = [];
  public append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove();
      node.parent = this;
      this.children.push(node);
      if (node instanceof FakeProgramFrame) queueMicrotask(() => node.load());
    }
  }
  public removeChild(node: FakeElement): void {
    this.children = this.children.filter((candidate) => candidate !== node);
    node.parent = undefined;
  }
  public replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) child.parent = undefined;
    this.children = [];
    this.append(...nodes);
  }
}

class FakeImage extends FakeElement {
  public alt = "";
  public decoding = "";
  public draggable = true;
  public naturalHeight = 720;
  public naturalWidth = 1_280;
  public src = "";
  public decodePromise: Promise<void> = Promise.resolve();
  public decode(): Promise<void> {
    return this.decodePromise;
  }
}

class FakeVideo extends FakeElement {
  public autoplay = true;
  public controls = true;
  public defaultMuted = false;
  public disablePictureInPicture = false;
  public loop = false;
  public muted = false;
  public playsInline = false;
  public poster = "";
  public preload = "";
  public readyState = 2;
  public src = "";
  public videoHeight = 720;
  public videoWidth = 1_280;
  public pauses = 0;
  public plays = 0;
  public load(): void {}
  public pause(): void {
    this.pauses += 1;
  }
  public play(): Promise<void> {
    this.plays += 1;
    return Promise.resolve();
  }
}

class FakeStream extends EventTarget {
  public closed = false;
  public close(): void {
    this.closed = true;
  }
  public send(value: unknown): void {
    const event = new Event("appearance-catalog") as Event & { data: string };
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    this.dispatchEvent(event);
  }
}

class FakeFace {
  public constructor(
    public readonly family: string,
    private readonly loaded: Promise<void> = Promise.resolve(),
  ) {}
  public async load(): Promise<FontFace> {
    await this.loaded;
    return this as unknown as FontFace;
  }
}

class MemoryStorage implements AppearanceProfileStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

type RawProfile = {
  readonly id: string;
  readonly label: string;
  readonly background: Record<string, unknown>;
  readonly light?: boolean;
};

function rawCatalog(
  marker: string,
  profiles: readonly RawProfile[],
  defaultProfile = "default",
  fontMarker = "same",
): unknown {
  const revision = marker.repeat(64);
  const asset = (assetMarker: string) =>
    `/api/v1/appearance/assets/${revision}/${assetMarker.repeat(64)}`;
  return {
    version: 2,
    revision,
    defaultProfile,
    font: {
      preset: "font",
      family: `BrowserTTY-${fontMarker}`,
      size: fontMarker === "large" ? 18 : 14,
      lineHeight: 1.4,
      features: ["liga", "calt"],
      faces: [
        { weight: 400, style: "normal", url: asset("1") },
        { weight: 700, style: "normal", url: asset("2") },
        { weight: 400, style: "italic", url: asset("3") },
        { weight: 700, style: "italic", url: asset("4") },
      ],
    },
    profiles: profiles.map((profile) => ({
      id: profile.id,
      label: profile.label,
      theme: {
        preset: profile.light ? "light" : "dark",
        foreground: profile.light ? "#102030" : "#d8dee9",
        background: profile.light ? "#f0f1f2" : "#0b0e14",
        cursor: profile.light ? "#203040" : "#ffffff",
        muted: profile.light ? "#405060" : "#738091",
        border: profile.light ? "#a0a1a2" : "#1d2430",
        palette: Array.from({ length: 16 }, (_, index) =>
          `#${index.toString(16).padStart(2, "0")}0102`,
        ),
      },
      background: profile.background,
    })),
  };
}

function solid(id: string, color: string, shade = 0.75): Record<string, unknown> {
  return { kind: "solid", preset: id, shade, color };
}

function image(marker: string, id = "wallpaper"): Record<string, unknown> {
  const revision = marker.repeat(64);
  return {
    kind: "image",
    preset: id,
    shade: 0.5,
    url: `/api/v1/appearance/assets/${revision}/${"9".repeat(64)}`,
    fit: "cover",
    position: "center",
  };
}

function video(marker: string): Record<string, unknown> {
  const revision = marker.repeat(64);
  return {
    kind: "video",
    preset: "motion",
    shade: 0.5,
    url: `/api/v1/appearance/assets/${revision}/${"8".repeat(64)}`,
    fit: "cover",
    position: "center",
    muted: true,
  };
}

function program(): Record<string, unknown> {
  return {
    kind: "program",
    preset: "default",
    shade: 0.4,
    backend: "canvas2d",
    code: "export default () => ({ frame() {} })",
    fps: 30,
    renderScale: 1,
  };
}

interface Harness {
  readonly activeFonts: Set<FontFace>;
  readonly applied: AppliedAppearance[];
  readonly control: FakeElement;
  readonly controller: AppearanceController;
  readonly createdFaces: FakeFace[];
  readonly document: FakeDocument;
  readonly errors: unknown[];
  readonly host: FakeHost;
  readonly profileControlHidden: unknown[];
  readonly programFrame: FakeProgramFrame;
  readonly root: FakeElement;
  readonly select: FakeSelect;
  readonly shade: FakeElement;
  readonly status: FakeElement;
  readonly storage: MemoryStorage;
  readonly stream: FakeStream;
  readonly video: FakeVideo;
}

function harness(
  initial: unknown,
  images: FakeImage[] = [],
  storage = new MemoryStorage(),
  loadFace: (family: string) => Promise<void> = () => Promise.resolve(),
): Harness {
  const document = new FakeDocument();
  const root = new FakeElement(document);
  const host = new FakeHost(document);
  const shade = new FakeElement(document);
  const control = new FakeElement(document);
  const select = new FakeSelect(document);
  const status = new FakeElement(document);
  const stream = new FakeStream();
  const videoElement = new FakeVideo(document);
  const programFrame = new FakeProgramFrame(document);
  const motion = Object.assign(new EventTarget(), { matches: false });
  const visibility = new EventTarget();
  const activeFonts = new Set<FontFace>();
  const createdFaces: FakeFace[] = [];
  const applied: AppliedAppearance[] = [];
  const errors: unknown[] = [];
  const profileControlHidden: unknown[] = [];
  const appearanceClient: AppearanceClientPlatform = {
    baseUrl: "http://127.0.0.1:3000/",
    fetch: async () => new Response(JSON.stringify(initial), { status: 200 }),
    createEventStream: () => stream,
  };
  const background: BackgroundPlatform = {
    origin: "http://127.0.0.1:3000",
    motionPreference: motion,
    visibilityTarget: visibility,
    createMessageChannel: fakeMessageChannel,
    createProgramFrame: () => programFrame as unknown as HTMLIFrameElement,
    createImage: () =>
      (images.shift() ?? new FakeImage(document)) as unknown as HTMLImageElement,
    createSolid: () => new FakeElement(document) as unknown as HTMLDivElement,
    createVideo: () => videoElement as unknown as HTMLVideoElement,
    createResizeObserver: () => ({ observe() {}, disconnect() {} }),
    requestFrame: () => 1,
    cancelFrame() {},
    devicePixelRatio: () => 1,
    isVisible: () => true,
  };
  const font: FontPlatform = {
    fonts: {
      add(face) {
        activeFonts.add(face);
        return this;
      },
      delete: (face) => activeFonts.delete(face),
    },
    createFace: (family) => {
      const face = new FakeFace(family, loadFace(family));
      createdFaces.push(face);
      return face as unknown as FontFace;
    },
  };
  const controller = new AppearanceController(
    {
      backgroundSource: host as unknown as HTMLElement,
      backgroundShade: shade as unknown as HTMLElement,
      profileControl: control as unknown as HTMLElement,
      profileSelect: select as unknown as HTMLSelectElement,
      profileStatus: status as unknown as HTMLElement,
      root: root as unknown as HTMLElement,
    },
    (appearance) => applied.push(appearance),
    {
      appearanceClient,
      background,
      font,
      profileStorage: storage,
      onProfileControlHidden: () => profileControlHidden.push(true),
      onError: (error) => errors.push(error),
    },
  );
  return {
    activeFonts,
    applied,
    control,
    controller,
    createdFaces,
    document,
    errors,
    host,
    profileControlHidden,
    programFrame,
    root,
    select,
    shade,
    status,
    storage,
    stream,
    video: videoElement,
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

const defaultProfile: RawProfile = {
  id: "default",
  label: "Default",
  background: solid("solid", "#010203"),
};
const lightProfile: RawProfile = {
  id: "light",
  label: "Paper Light",
  background: solid("paper", "#e0e1e2", 0.25),
  light: true,
};

describe("AppearanceController", () => {
  it("derives native control color schemes from the committed theme", () => {
    expect(appearanceColorScheme("#0b0e14")).toBe("dark");
    expect(appearanceColorScheme("#f0f1f2")).toBe("light");
  });

  it("atomically commits the catalog, accessible options, font, and theme", async () => {
    const state = harness(rawCatalog("a", [defaultProfile, lightProfile]));
    await state.controller.start();

    expect(state.activeFonts.size).toBe(4);
    expect(state.host.dataset.backgroundKind).toBe("solid");
    expect(state.shade.style.opacity).toBe("0.75");
    expect(state.root.style.getPropertyValue("--terminal-font-family")).toBe(
      '"BrowserTTY-same", monospace',
    );
    expect(state.root.style.getPropertyValue("--terminal-fg")).toBe("#d8dee9");
    expect(state.root.style.getPropertyValue("color-scheme")).toBe("dark");
    expect(state.root.style.getPropertyValue("--terminal-selection-fg")).toBe(
      "#0b0e14",
    );
    expect(state.root.dataset.appearanceRevision).toBe("a".repeat(64));
    expect(state.root.dataset.appearanceProfile).toBe("default");
    expect(state.control.hidden).toBe(false);
    expect(state.select.children.map(({ value, textContent }) => [value, textContent])).toEqual([
      ["default", "Default"],
      ["light", "Paper Light"],
    ]);
    expect(state.applied).toMatchObject([
      { fontChanged: true, profile: { id: "default" } },
    ]);
  });

  it("switches and restores an exact-session profile without reloading fonts", async () => {
    const state = harness(rawCatalog("a", [defaultProfile, lightProfile]));
    await state.controller.start();
    await state.controller.bindSession("a".repeat(32));
    expect(await state.controller.selectProfile("light")).toBe(true);

    expect(state.controller.selectedProfileId()).toBe("light");
    expect(state.createdFaces).toHaveLength(4);
    expect(state.root.style.getPropertyValue("--terminal-bg")).toBe("#f0f1f2");
    expect(state.root.style.getPropertyValue("color-scheme")).toBe("light");
    expect(state.applied.at(-1)).toMatchObject({
      fontChanged: false,
      profile: { id: "light" },
    });
    expect(JSON.parse(state.storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)!)).toEqual({
      version: 1,
      sessionId: "a".repeat(32),
      profileId: "light",
    });

    const restored = harness(
      rawCatalog("a", [defaultProfile, lightProfile]),
      [],
      state.storage,
    );
    await restored.controller.start();
    await restored.controller.bindSession("a".repeat(32));
    expect(restored.controller.selectedProfileId()).toBe("light");
    expect(restored.status.textContent).toContain("Restored");
  });

  it("does not inherit a cloned sessionStorage choice into a new PTY", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "a".repeat(32),
        profileId: "light",
      }),
    );
    const state = harness(
      rawCatalog("a", [defaultProfile, lightProfile]),
      [],
      storage,
    );
    await state.controller.start();
    await state.controller.bindSession("b".repeat(32));
    expect(state.controller.selectedProfileId()).toBe("default");
    expect(JSON.parse(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)!)).toEqual({
      version: 1,
      sessionId: "b".repeat(32),
      profileId: "default",
    });
  });

  it("retains a selected ID across hot reload and falls back when removed", async () => {
    const state = harness(rawCatalog("a", [defaultProfile, lightProfile]));
    await state.controller.start();
    await state.controller.bindSession("a".repeat(32));
    await state.controller.selectProfile("light");

    state.stream.send(
      rawCatalog("b", [
        defaultProfile,
        { ...lightProfile, background: solid("paper", "#fafafa", 0.2) },
      ]),
    );
    await settle();
    expect(state.controller.selectedProfileId()).toBe("light");
    expect(state.shade.style.opacity).toBe("0.2");
    // Identical immutable font digests survive a catalog-only revision.
    expect(state.createdFaces).toHaveLength(4);
    expect(state.applied.at(-1)?.fontChanged).toBe(false);

    state.document.activeElement = state.select;
    state.stream.send(rawCatalog("c", [defaultProfile]));
    await settle();
    expect(state.controller.selectedProfileId()).toBe("default");
    expect(state.control.hidden).toBe(true);
    expect(state.profileControlHidden).toEqual([true]);
    expect(state.status.textContent).toContain("no longer available");
  });

  it("restores an exact-session choice when the catalog arrives after PTY binding", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "a".repeat(32),
        profileId: "light",
      }),
    );
    const state = harness({}, [], storage);
    await state.controller.start();
    await state.controller.bindSession("a".repeat(32));

    state.stream.send(rawCatalog("a", [defaultProfile, lightProfile]));
    await settle();

    expect(state.controller.selectedProfileId()).toBe("light");
    expect(JSON.parse(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)!)).toEqual({
      version: 1,
      sessionId: "a".repeat(32),
      profileId: "light",
    });
  });

  it("resolves a bound session against the catalog currently being prepared", async () => {
    let resolveFont!: () => void;
    const font = new Promise<void>((resolve) => {
      resolveFont = resolve;
    });
    const storage = new MemoryStorage();
    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "a".repeat(32),
        profileId: "light",
      }),
    );
    const state = harness(
      rawCatalog("a", [defaultProfile]),
      [],
      storage,
      (family) => family.includes("slow") ? font : Promise.resolve(),
    );
    await state.controller.start();
    state.stream.send(
      rawCatalog("b", [defaultProfile, lightProfile], "default", "slow"),
    );
    await Promise.resolve();

    await state.controller.bindSession("a".repeat(32));
    expect(JSON.parse(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)!)).toMatchObject({
      profileId: "light",
    });
    resolveFont();
    await settle();

    expect(state.root.dataset.appearanceRevision).toBe("b".repeat(64));
    expect(state.controller.selectedProfileId()).toBe("light");
  });

  it("queues session restoration behind an in-flight catalog transition", async () => {
    const storage = new MemoryStorage();
    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "a".repeat(32),
        profileId: "light",
      }),
    );
    const document = new FakeDocument();
    const pendingImage = new FakeImage(document);
    let resolveImage!: () => void;
    pendingImage.decodePromise = new Promise((resolve) => {
      resolveImage = resolve;
    });
    const nextDefault: RawProfile = {
      ...defaultProfile,
      background: image("b"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile, lightProfile]),
      [pendingImage],
      storage,
    );
    await state.controller.start();

    state.stream.send(rawCatalog("b", [nextDefault, lightProfile]));
    await Promise.resolve();
    const binding = state.controller.bindSession("a".repeat(32));
    resolveImage();
    await binding;
    await settle();

    expect(state.root.dataset.appearanceRevision).toBe("b".repeat(64));
    expect(state.controller.selectedProfileId()).toBe("light");
    expect(state.applied.at(-1)).toMatchObject({
      catalog: { revision: "b".repeat(64) },
      fontChanged: false,
      profile: { id: "light" },
    });
    expect(state.errors).toEqual([]);
  });

  it("restarts catalog preparation for the latest session without exposing intermediate layers", async () => {
    const document = new FakeDocument();
    const defaultImage = new FakeImage(document);
    defaultImage.decodePromise = new Promise(() => {});
    const firstSessionImage = new FakeImage(document);
    firstSessionImage.decodePromise = new Promise(() => {});
    const secondSessionImage = new FakeImage(document);
    const storage = new MemoryStorage();
    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "a".repeat(32),
        profileId: "first-session",
      }),
    );
    const nextDefault: RawProfile = {
      ...defaultProfile,
      background: image("b", "next-default"),
    };
    const firstSession: RawProfile = {
      id: "first-session",
      label: "First Session",
      background: image("b", "first-session"),
    };
    const secondSession: RawProfile = {
      id: "second-session",
      label: "Second Session",
      background: image("b", "second-session"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile]),
      [defaultImage, firstSessionImage, secondSessionImage],
      storage,
    );
    await state.controller.start();
    const originalLayer = state.host.children[0];

    state.stream.send(
      rawCatalog("b", [nextDefault, firstSession, secondSession]),
    );
    await Promise.resolve();
    await state.controller.bindSession("a".repeat(32));
    for (let index = 0; index < 8 && firstSessionImage.src === ""; index += 1) {
      await Promise.resolve();
    }
    expect(firstSessionImage.src).not.toBe("");
    expect(state.host.children[0]).toBe(originalLayer);

    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "b".repeat(32),
        profileId: "second-session",
      }),
    );
    await state.controller.bindSession("b".repeat(32));
    await settle();

    expect(defaultImage.src).toBe("");
    expect(firstSessionImage.src).toBe("");
    expect(state.root.dataset.appearanceRevision).toBe("b".repeat(64));
    expect(state.controller.selectedProfileId()).toBe("second-session");
    expect(state.host.children).toEqual([secondSessionImage]);
    expect(JSON.parse(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)!)).toEqual({
      version: 1,
      sessionId: "b".repeat(32),
      profileId: "second-session",
    });
    expect(state.errors).toEqual([]);
  });

  it("keeps the true last-good layer when a late session profile fails", async () => {
    const document = new FakeDocument();
    const supersededDefault = new FakeImage(document);
    supersededDefault.decodePromise = new Promise(() => {});
    const brokenSession = new FakeImage(document);
    brokenSession.decodePromise = Promise.reject(new Error("broken session image"));
    const storage = new MemoryStorage();
    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "a".repeat(32),
        profileId: "broken",
      }),
    );
    const nextDefault: RawProfile = {
      ...defaultProfile,
      background: image("b", "next-default"),
    };
    const broken: RawProfile = {
      id: "broken",
      label: "Broken",
      background: image("b", "broken"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile]),
      [supersededDefault, brokenSession],
      storage,
    );
    await state.controller.start();
    const originalLayer = state.host.children[0];

    state.stream.send(rawCatalog("b", [nextDefault, broken]));
    await Promise.resolve();
    await state.controller.bindSession("a".repeat(32));
    await settle();

    expect(supersededDefault.src).toBe("");
    expect(state.host.children[0]).toBe(originalLayer);
    expect(state.root.dataset.appearanceRevision).toBe("a".repeat(64));
    expect(state.controller.selectedProfileId()).toBe("default");
    expect(state.errors).toHaveLength(1);
  });

  it("lets a user choice supersede a restore queued during catalog preparation", async () => {
    const document = new FakeDocument();
    const pendingDefault = new FakeImage(document);
    pendingDefault.decodePromise = new Promise(() => {});
    const storage = new MemoryStorage();
    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "a".repeat(32),
        profileId: "light",
      }),
    );
    const nextDefault: RawProfile = {
      ...defaultProfile,
      background: image("b", "next-default"),
    };
    const userProfile: RawProfile = {
      id: "user",
      label: "User Choice",
      background: solid("user", "#405060"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile, lightProfile, userProfile]),
      [pendingDefault],
      storage,
    );
    await state.controller.start();

    state.stream.send(rawCatalog("b", [nextDefault, lightProfile, userProfile]));
    await Promise.resolve();
    await state.controller.bindSession("a".repeat(32));
    expect(await state.controller.selectProfile("user")).toBe(false);
    await settle();

    expect(pendingDefault.src).toBe("");
    expect(state.controller.selectedProfileId()).toBe("user");
    expect(JSON.parse(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)!)).toEqual({
      version: 1,
      sessionId: "a".repeat(32),
      profileId: "user",
    });
    expect(state.errors).toEqual([]);
  });

  it("restores the picker and last-good layer when a queued choice fails", async () => {
    const document = new FakeDocument();
    const pendingDefault = new FakeImage(document);
    pendingDefault.decodePromise = new Promise(() => {});
    const brokenUser = new FakeImage(document);
    brokenUser.decodePromise = Promise.reject(new Error("broken queued choice"));
    const userProfile: RawProfile = {
      id: "user",
      label: "User Choice",
      background: solid("user", "#405060"),
    };
    const nextDefault: RawProfile = {
      ...defaultProfile,
      background: image("b", "next-default"),
    };
    const brokenCandidate: RawProfile = {
      ...userProfile,
      background: image("b", "broken-user"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile, userProfile]),
      [pendingDefault, brokenUser],
    );
    await state.controller.start();
    const originalLayer = state.host.children[0];

    state.stream.send(rawCatalog("b", [nextDefault, brokenCandidate]));
    await Promise.resolve();
    expect(await state.controller.selectProfile("user")).toBe(false);
    await settle();

    expect(state.host.children[0]).toBe(originalLayer);
    expect(state.root.dataset.appearanceRevision).toBe("a".repeat(64));
    expect(state.controller.selectedProfileId()).toBe("default");
    expect(state.select.value).toBe("default");
    expect(state.status.textContent).toContain("previous appearance");
    expect(state.errors).toHaveLength(1);
  });

  it("does not let stale asynchronous media overwrite a rapid newer choice", async () => {
    let resolveImage!: () => void;
    const document = new FakeDocument();
    const pendingImage = new FakeImage(document);
    pendingImage.decodePromise = new Promise((resolve) => {
      resolveImage = resolve;
    });
    const imageProfile: RawProfile = {
      id: "image",
      label: "Image",
      background: image("a"),
    };
    const third: RawProfile = {
      id: "third",
      label: "Third",
      background: solid("third", "#405060"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile, imageProfile, third]),
      [pendingImage],
    );
    await state.controller.start();
    const first = state.controller.selectProfile("image");
    await Promise.resolve();
    expect(state.select.attributes.get("aria-busy")).toBe("true");
    expect(state.select.disabled).toBe(false);
    const second = state.controller.selectProfile("third");
    resolveImage();
    expect(await second).toBe(true);
    expect(await first).toBe(false);
    expect(state.controller.selectedProfileId()).toBe("third");
    expect((state.host.children[0] as FakeElement).style.backgroundColor).toBe(
      "#405060",
    );
  });

  it("does not restart the latest deferred choice from a stale transition", async () => {
    let resolveFirst!: () => void;
    let resolveLatest!: () => void;
    const document = new FakeDocument();
    const firstImage = new FakeImage(document);
    firstImage.decodePromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const latestImage = new FakeImage(document);
    latestImage.decodePromise = new Promise((resolve) => {
      resolveLatest = resolve;
    });
    const unexpectedImage = new FakeImage(document);
    unexpectedImage.decode = () => Promise.reject(
      new Error("latest choice was prepared twice"),
    );
    const first: RawProfile = {
      id: "first",
      label: "First",
      background: image("a", "first"),
    };
    const latest: RawProfile = {
      id: "latest",
      label: "Latest",
      background: image("a", "latest"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile, first, latest]),
      [firstImage, latestImage, unexpectedImage],
    );
    await state.controller.start();

    const firstChoice = state.controller.selectProfile("first");
    await Promise.resolve();
    const latestChoice = state.controller.selectProfile("latest");
    resolveFirst();
    expect(await firstChoice).toBe(false);
    await Promise.resolve();

    resolveLatest();
    expect(await latestChoice).toBe(true);
    expect(state.controller.selectedProfileId()).toBe("latest");
    expect(state.errors).toEqual([]);
  });

  it("cancels a slow choice when the user reselects the active profile", async () => {
    let resolveImage!: () => void;
    const document = new FakeDocument();
    const pendingImage = new FakeImage(document);
    pendingImage.decodePromise = new Promise((resolve) => {
      resolveImage = resolve;
    });
    const imageProfile: RawProfile = {
      id: "image",
      label: "Image",
      background: image("a"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile, imageProfile]),
      [pendingImage],
    );
    await state.controller.start();
    const pending = state.controller.selectProfile("image");
    await Promise.resolve();

    expect(await state.controller.selectProfile("default")).toBe(true);
    resolveImage();
    expect(await pending).toBe(false);

    expect(state.controller.selectedProfileId()).toBe("default");
    expect((state.host.children[0] as FakeElement).style.backgroundColor).toBe(
      "#010203",
    );
    expect(state.select.attributes.has("aria-busy")).toBe(false);
  });

  it("cancels an old session transition before binding a replacement session", async () => {
    let resolveImage!: () => void;
    const document = new FakeDocument();
    const pendingImage = new FakeImage(document);
    pendingImage.decodePromise = new Promise((resolve) => {
      resolveImage = resolve;
    });
    const imageProfile: RawProfile = {
      id: "image",
      label: "Image",
      background: image("a"),
    };
    const storage = new MemoryStorage();
    const state = harness(
      rawCatalog("a", [defaultProfile, imageProfile]),
      [pendingImage],
      storage,
    );
    await state.controller.start();
    await state.controller.bindSession("a".repeat(32));
    const pending = state.controller.selectProfile("image");
    await Promise.resolve();
    storage.setItem(
      APPEARANCE_PROFILE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        sessionId: "b".repeat(32),
        profileId: "default",
      }),
    );

    await state.controller.bindSession("b".repeat(32));
    resolveImage();
    expect(await pending).toBe(false);

    expect(state.controller.selectedProfileId()).toBe("default");
    expect(JSON.parse(storage.getItem(APPEARANCE_PROFILE_STORAGE_KEY)!)).toEqual({
      version: 1,
      sessionId: "b".repeat(32),
      profileId: "default",
    });
  });

  it("does not let a stale font load block choices after a newer catalog commits", async () => {
    let resolveSlowFont!: () => void;
    const slowFont = new Promise<void>((resolve) => {
      resolveSlowFont = resolve;
    });
    const state = harness(
      rawCatalog("a", [defaultProfile, lightProfile]),
      [],
      new MemoryStorage(),
      (family) => family.includes("slow") ? slowFont : Promise.resolve(),
    );
    await state.controller.start();

    state.stream.send(
      rawCatalog("b", [defaultProfile, lightProfile], "default", "slow"),
    );
    await Promise.resolve();
    state.stream.send(
      rawCatalog("c", [defaultProfile, lightProfile], "default", "fast"),
    );
    await settle();
    expect(state.root.dataset.appearanceRevision).toBe("c".repeat(64));
    expect(await state.controller.selectProfile("light")).toBe(true);
    expect(state.controller.selectedProfileId()).toBe("light");

    resolveSlowFont();
    await settle();
    expect(state.root.dataset.appearanceRevision).toBe("c".repeat(64));
    expect(state.controller.selectedProfileId()).toBe("light");
  });

  it("does not let a stale catalog restart a newer in-flight profile choice", async () => {
    let resolveSlowFont!: () => void;
    let resolveImage!: () => void;
    const slowFont = new Promise<void>((resolve) => {
      resolveSlowFont = resolve;
    });
    const document = new FakeDocument();
    const pendingImage = new FakeImage(document);
    pendingImage.decodePromise = new Promise((resolve) => {
      resolveImage = resolve;
    });
    const unexpectedSecondImage = new FakeImage(document);
    unexpectedSecondImage.decode = () => Promise.reject(
      new Error("stale catalog restarted the profile transition"),
    );
    const imageProfileB: RawProfile = {
      id: "image",
      label: "Image",
      background: image("b"),
    };
    const imageProfileC: RawProfile = {
      ...imageProfileB,
      background: image("c"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile, { ...imageProfileB, background: image("a") }]),
      [pendingImage, unexpectedSecondImage],
      new MemoryStorage(),
      (family) => family.includes("slow") ? slowFont : Promise.resolve(),
    );
    await state.controller.start();

    state.stream.send(
      rawCatalog("b", [defaultProfile, imageProfileB], "default", "slow"),
    );
    await Promise.resolve();
    state.stream.send(
      rawCatalog("c", [defaultProfile, imageProfileC], "default", "fast"),
    );
    await settle();

    const choice = state.controller.selectProfile("image");
    await Promise.resolve();
    resolveSlowFont();
    await settle();
    expect(state.controller.selectedProfileId()).toBe("default");

    resolveImage();
    expect(await choice).toBe(true);
    expect(state.controller.selectedProfileId()).toBe("image");
    expect(state.errors).toEqual([]);
  });

  it("retains the last-good profile and catalog when media preparation fails", async () => {
    const document = new FakeDocument();
    const brokenImage = new FakeImage(document);
    brokenImage.decodePromise = Promise.reject(new Error("bad image"));
    const imageProfile: RawProfile = {
      id: "image",
      label: "Broken Image",
      background: image("a"),
    };
    const state = harness(
      rawCatalog("a", [defaultProfile, imageProfile]),
      [brokenImage],
    );
    await state.controller.start();
    const previousSource = state.host.children[0];
    expect(await state.controller.selectProfile("image")).toBe(false);

    expect(state.errors).toHaveLength(1);
    expect(state.host.children[0]).toBe(previousSource);
    expect(state.root.dataset.appearanceProfile).toBe("default");
    expect(state.select.value).toBe("default");
    expect(state.status.textContent).toContain("previous appearance");
  });

  it("reports an active program failure once while retaining its solid fallback", async () => {
    const programmableProfile: RawProfile = {
      id: "default",
      label: "Programmable",
      background: program(),
    };
    const state = harness(rawCatalog("a", [programmableProfile]));
    await state.controller.start();
    expect(state.host.dataset.backgroundBackend).toBe("canvas2d");

    state.programFrame.reply({ type: "error", message: "program frame failed" });
    state.programFrame.reply({ type: "error", message: "duplicate" });
    await settle();

    expect(state.host.dataset.backgroundBackend).toBe("solid");
    expect(state.host.children).toHaveLength(1);
    expect(state.host.children[0]?.style.backgroundColor).toBe("#0b0e14");
    expect(state.errors).toHaveLength(1);
    expect(state.errors[0]).toMatchObject({ message: "program frame failed" });
  });

  it("closes the stream and removes live media, listeners, and fonts", async () => {
    const motionProfile: RawProfile = {
      id: "default",
      label: "Motion",
      background: video("a"),
    };
    const state = harness(rawCatalog("a", [motionProfile]));
    await state.controller.start();
    expect(state.video.plays).toBe(1);
    expect(state.host.children).toHaveLength(1);
    expect(state.activeFonts.size).toBe(4);

    state.controller.destroy();
    expect(state.stream.closed).toBe(true);
    expect(state.video.pauses).toBeGreaterThanOrEqual(1);
    expect(state.video.src).toBe("");
    expect(state.host.children).toEqual([]);
    expect(state.activeFonts.size).toBe(0);
  });
});
