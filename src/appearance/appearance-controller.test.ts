import { describe, expect, it } from "vitest";
import type { PublicAppearanceSnapshot } from "../../shared/appearance-protocol.js";
import type { AppearanceClientPlatform } from "./appearance-client.js";
import { AppearanceController } from "./appearance-controller.js";
import type { BackgroundPlatform } from "./background-engine.js";
import type { FontPlatform } from "./font-manager.js";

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

class FakeElement extends EventTarget {
  public className = "";
  public readonly dataset: Record<string, string> = {};
  public readonly style = new FakeStyle();
  public readonly attributes = new Map<string, string>();
  public ownerDocument = {} as Document;
  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  public removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "src" && "src" in this) (this as { src: string }).src = "";
  }
}

class FakeHost extends FakeElement {
  public clientHeight = 720;
  public clientWidth = 1_280;
  public children: unknown[] = [];
  public replaceChildren(...nodes: unknown[]): void {
    this.children = nodes;
  }
}

class FakeImage extends FakeElement {
  public alt = "";
  public decoding = "";
  public draggable = true;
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
    const event = new Event("appearance") as Event & { data: string };
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    this.dispatchEvent(event);
  }
}

class FakeFace {
  public constructor(public readonly family: string) {}
  public async load(): Promise<FontFace> {
    return this as unknown as FontFace;
  }
}

function rawSnapshot(
  marker: string,
  background: Record<string, unknown>,
): unknown {
  const revision = marker.repeat(64);
  const asset = (assetMarker: string) =>
    `/api/v1/appearance/assets/${revision}/${assetMarker.repeat(64)}`;
  return {
    version: 1,
    revision,
    font: {
      preset: `font-${marker}`,
      family: `BrowserTTY-${marker}`,
      size: marker === "c" ? 18 : 14,
      lineHeight: 1.4,
      features: ["liga", "calt"],
      faces: [
        { weight: 400, style: "normal", url: asset("1") },
        { weight: 700, style: "normal", url: asset("2") },
        { weight: 400, style: "italic", url: asset("3") },
        { weight: 700, style: "italic", url: asset("4") },
      ],
    },
    theme: {
      preset: `theme-${marker}`,
      foreground: marker === "c" ? "#abcdef" : "#d8dee9",
      background: marker === "c" ? "#102030" : "#0b0e14",
      cursor: "#ffffff",
      muted: "#738091",
      border: "#1d2430",
      palette: Array.from({ length: 16 }, (_, index) =>
        `#${index.toString(16).padStart(2, "0")}0102`,
      ),
    },
    background,
  };
}

function solid(marker: string): Record<string, unknown> {
  return {
    kind: "solid",
    preset: `solid-${marker}`,
    shade: marker === "c" ? 0.25 : 0.75,
    color: marker === "c" ? "#405060" : "#010203",
  };
}

function image(marker: string): Record<string, unknown> {
  const revision = marker.repeat(64);
  return {
    kind: "image",
    preset: `image-${marker}`,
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
    preset: `video-${marker}`,
    shade: 0.5,
    url: `/api/v1/appearance/assets/${revision}/${"8".repeat(64)}`,
    fit: "cover",
    position: "center",
    muted: true,
  };
}

interface Harness {
  readonly activeFonts: Set<FontFace>;
  readonly applied: PublicAppearanceSnapshot[];
  readonly controller: AppearanceController;
  readonly errors: unknown[];
  readonly host: FakeHost;
  readonly root: FakeElement;
  readonly shade: FakeElement;
  readonly stream: FakeStream;
  readonly video: FakeVideo;
}

function harness(
  initial: unknown,
  createImage: () => FakeImage = () => new FakeImage(),
): Harness {
  const root = new FakeElement();
  const host = new FakeHost();
  const shade = new FakeElement();
  const stream = new FakeStream();
  const videoElement = new FakeVideo();
  const motion = Object.assign(new EventTarget(), { matches: false });
  const visibility = new EventTarget();
  const activeFonts = new Set<FontFace>();
  const applied: PublicAppearanceSnapshot[] = [];
  const errors: unknown[] = [];
  const appearanceClient: AppearanceClientPlatform = {
    baseUrl: "http://127.0.0.1:3000/",
    fetch: async () => new Response(JSON.stringify(initial), { status: 200 }),
    createEventStream: () => stream,
  };
  const background: BackgroundPlatform = {
    origin: "http://127.0.0.1:3000",
    motionPreference: motion,
    visibilityTarget: visibility,
    createCanvas: () => {
      throw new Error("Canvas is not expected in this test.");
    },
    createImage: () => createImage() as unknown as HTMLImageElement,
    createSolid: () => new FakeElement() as unknown as HTMLDivElement,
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
    createFace: (family) => new FakeFace(family) as unknown as FontFace,
  };
  const controller = new AppearanceController(
    {
      backgroundSource: host as unknown as HTMLElement,
      backgroundShade: shade as unknown as HTMLElement,
      root: root as unknown as HTMLElement,
    },
    (snapshot) => applied.push(snapshot),
    {
      appearanceClient,
      background,
      font,
      onError: (error) => errors.push(error),
    },
  );
  return {
    activeFonts,
    applied,
    controller,
    errors,
    host,
    root,
    shade,
    stream,
    video: videoElement,
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe("AppearanceController", () => {
  it("commits prepared font, background, theme, revision, and callback together", async () => {
    const state = harness(rawSnapshot("a", solid("a")));
    await state.controller.start();
    expect(state.activeFonts.size).toBe(4);
    expect(state.host.dataset.backgroundKind).toBe("solid");
    expect(state.shade.style.opacity).toBe("0.75");
    expect(state.root.style.getPropertyValue("--terminal-font-family")).toBe(
      '"BrowserTTY-a", monospace',
    );
    expect(state.root.style.getPropertyValue("--terminal-fg")).toBe("#d8dee9");
    expect(state.root.dataset.appearanceRevision).toBe("a".repeat(64));
    expect(state.applied.map(({ revision }) => revision)).toEqual([
      "a".repeat(64),
    ]);
  });

  it("does not let stale asynchronous media overwrite a newer revision", async () => {
    let resolveImage!: () => void;
    const pendingImage = new FakeImage();
    pendingImage.decodePromise = new Promise((resolve) => {
      resolveImage = resolve;
    });
    const state = harness(
      rawSnapshot("a", solid("a")),
      () => pendingImage,
    );
    await state.controller.start();
    state.stream.send(rawSnapshot("b", image("b")));
    await settle();
    state.stream.send(rawSnapshot("c", solid("c")));
    await settle();
    resolveImage();
    await settle();

    expect(state.root.dataset.appearanceRevision).toBe("c".repeat(64));
    expect(state.root.style.getPropertyValue("--terminal-font-size")).toBe(
      "18px",
    );
    expect(
      (state.host.children[0] as FakeElement).style.backgroundColor,
    ).toBe("#405060");
    expect(state.applied.map(({ revision }) => revision)).toEqual([
      "a".repeat(64),
      "c".repeat(64),
    ]);
  });

  it("retains the last-good font, theme, background, and callback on failure", async () => {
    const brokenImage = new FakeImage();
    brokenImage.decode = () => Promise.reject(new Error("bad image"));
    const state = harness(
      rawSnapshot("a", solid("a")),
      () => brokenImage,
    );
    await state.controller.start();
    const previousSource = state.host.children[0];
    state.stream.send(rawSnapshot("b", image("b")));
    await settle();

    expect(state.errors).toHaveLength(1);
    expect(state.host.children[0]).toBe(previousSource);
    expect(state.root.dataset.appearanceRevision).toBe("a".repeat(64));
    expect(state.root.style.getPropertyValue("--terminal-font-family")).toBe(
      '"BrowserTTY-a", monospace',
    );
    expect(state.applied).toHaveLength(1);
    expect(
      [...state.activeFonts].every(
        (face) => (face as unknown as FakeFace).family === "BrowserTTY-a",
      ),
    ).toBe(true);
  });

  it("closes the stream and removes live media and fonts on destroy", async () => {
    const state = harness(rawSnapshot("a", video("a")));
    await state.controller.start();
    expect(state.video.plays).toBe(1);
    expect(state.host.children).toHaveLength(1);
    expect(state.activeFonts.size).toBe(4);

    state.controller.destroy();
    expect(state.stream.closed).toBe(true);
    expect(state.video.pauses).toBe(1);
    expect(state.video.src).toBe("");
    expect(state.host.children).toEqual([]);
    expect(state.activeFonts.size).toBe(0);
  });
});
