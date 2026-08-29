import { describe, expect, it } from "vitest";
import {
  BACKGROUND_PREPARATION_TIMEOUT_MS,
  BackgroundEngine,
  MAX_BACKGROUND_MEDIA_DIMENSION,
  MAX_BACKGROUND_MEDIA_PIXELS,
  MAX_BACKGROUND_PIXELS,
  boundedCanvasSize,
  type BackgroundPlatform,
  type ResolvedBackground,
} from "./background-engine.js";
import { PROGRAM_BACKGROUND_DISPOSE_TIMEOUT_MS } from "./program-background.js";

class FakeElement extends EventTarget {
  public parent: FakeHost | undefined;
  public className = "";
  public readonly dataset: Record<string, string> = {};
  public readonly style: Record<string, string> = {};
  public readonly attributes = new Map<string, string>();

  public remove(): void {
    this.parent?.removeChild(this);
  }

  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  public removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "src" && "src" in this) (this as { src: string }).src = "";
    if (name === "poster" && "poster" in this) {
      (this as { poster: string }).poster = "";
    }
  }
}

class FakeImage extends FakeElement {
  public alt = "";
  public decoding = "auto";
  public draggable = true;
  public naturalHeight = 8;
  public naturalWidth = 8;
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
  public videoHeight = 9;
  public videoWidth = 16;
  public pauses = 0;
  public plays = 0;
  public loads = 0;
  public load(): void {
    this.loads += 1;
  }
  public pause(): void {
    this.pauses += 1;
  }
  public play(): Promise<void> {
    this.plays += 1;
    return Promise.resolve();
  }
}

class FakeMessagePort extends EventTarget {
  public peer: FakeMessagePort | undefined;
  public readonly messages: unknown[] = [];
  public closed = false;

  public postMessage(message: unknown): void {
    if (this.closed) return;
    this.messages.push(message);
    const peer = this.peer;
    if (peer === undefined || peer.closed) return;
    queueMicrotask(() => {
      if (!peer.closed) {
        peer.dispatchEvent(new MessageEvent("message", { data: message }));
      }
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

class FakeFrame extends FakeElement {
  public inert = false;
  public referrerPolicy = "";
  public srcdoc = "";
  public tabIndex = 0;
  public initialization: Record<string, unknown> | undefined;
  public bootstrapPort: FakeMessagePort | undefined;
  public readonly received: unknown[] = [];

  public constructor(
    private readonly automaticMessage?: Record<string, unknown>,
    private readonly automaticDisposeAck = true,
  ) {
    super();
  }

  public readonly contentWindow = {
    postMessage: (
      message: unknown,
      _targetOrigin: string,
      ports?: readonly Transferable[],
    ) => {
      this.initialization = message as Record<string, unknown>;
      this.bootstrapPort = ports?.[0] as unknown as FakeMessagePort;
      this.bootstrapPort?.addEventListener("message", (event) => {
        const data = (event as MessageEvent<unknown>).data;
        this.received.push(data);
        if (
          this.automaticDisposeAck &&
          typeof data === "object" &&
          data !== null &&
          (data as { type?: unknown }).type === "dispose"
        ) {
          queueMicrotask(() => this.reply({ type: "disposed" }));
        }
      });
      this.bootstrapPort?.start();
      const automaticMessage = this.automaticMessage;
      if (automaticMessage !== undefined) {
        queueMicrotask(() => this.reply(automaticMessage));
      }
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
      this.children.push(node);
      node.parent = this;
      if (node instanceof FakeFrame) queueMicrotask(() => node.load());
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

class MotionPreference extends EventTarget {
  public matches = false;
}

interface PlatformState {
  readonly frames: Map<number, FrameRequestCallback>;
  readonly lifecycle: EventTarget;
  readonly motion: MotionPreference;
  readonly platform: BackgroundPlatform;
  readonly programFrames: FakeFrame[];
  readonly timerDelays: Map<number, number>;
  readonly timers: Map<number, () => void>;
  readonly visibility: EventTarget;
  visible: boolean;
}

function platform(overrides: Partial<BackgroundPlatform> = {}): PlatformState {
  const motion = new MotionPreference();
  const visibility = new EventTarget();
  const lifecycle = new EventTarget();
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<number, () => void>();
  const timerDelays = new Map<number, number>();
  const programFrames: FakeFrame[] = [];
  let nextHandle = 1;
  const state = {
    frames,
    lifecycle,
    motion,
    programFrames,
    timers,
    timerDelays,
    visibility,
    visible: true,
    platform: undefined as unknown as BackgroundPlatform,
  } satisfies PlatformState;
  state.platform = {
    origin: "http://127.0.0.1:3000",
    motionPreference: motion,
    visibilityTarget: visibility,
    pageLifecycleTarget: lifecycle,
    createMessageChannel: fakeMessageChannel,
    createProgramFrame: () => {
      const frame = new FakeFrame({ type: "ready" });
      programFrames.push(frame);
      return frame as unknown as HTMLIFrameElement;
    },
    createImage: () => new FakeImage() as unknown as HTMLImageElement,
    createSolid: () => new FakeElement() as unknown as HTMLDivElement,
    createVideo: () => new FakeVideo() as unknown as HTMLVideoElement,
    createResizeObserver: () => ({ observe() {}, disconnect() {} }),
    requestFrame: (callback) => {
      const id = nextHandle++;
      frames.set(id, callback);
      return id;
    },
    cancelFrame: (id) => { frames.delete(id); },
    setTimer: (callback, milliseconds) => {
      const id = nextHandle++;
      timers.set(id, callback);
      timerDelays.set(id, milliseconds);
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
      timerDelays.delete(id);
    },
    devicePixelRatio: () => 1,
    isVisible: () => state.visible,
    ...overrides,
  };
  return state;
}

function runFrame(state: PlatformState, timestamp: number): void {
  const entry = state.frames.entries().next().value as
    | [number, FrameRequestCallback]
    | undefined;
  if (entry === undefined) throw new Error("No animation frame is pending.");
  state.frames.delete(entry[0]);
  entry[1](timestamp);
}

function runTimer(state: PlatformState): number {
  const entry = state.timers.entries().next().value as
    | [number, () => void]
    | undefined;
  if (entry === undefined) throw new Error("No timer is pending.");
  const delay = state.timerDelays.get(entry[0]) ?? 0;
  state.timers.delete(entry[0]);
  state.timerDelays.delete(entry[0]);
  entry[1]();
  return delay;
}

function pageTransition(type: "pagehide" | "pageshow", persisted: boolean): Event {
  const event = new Event(type);
  Object.defineProperty(event, "persisted", { value: persisted });
  return event;
}

const solid: ResolvedBackground = {
  kind: "solid",
  preset: "night",
  shade: 0.4,
  color: "#010203",
};

const theme = {
  preset: "default",
  foreground: "#d8dee9",
  background: "#0b0e14",
  cursor: "#e6edf3",
  muted: "#738091",
  border: "#1d2430",
  palette: Array.from({ length: 16 }, () => "#000000"),
} as const;

function program(
  backend: "canvas2d" | "webgl2" | "webgpu" = "canvas2d",
  fps = 30,
): ResolvedBackground {
  return {
    kind: "program",
    preset: `program-${backend}`,
    backend,
    code: "export default () => ({ frame() {} })",
    shade: 0.3,
    fps,
    renderScale: 1,
  };
}

async function flushMessages(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("boundedCanvasSize", () => {
  it("caps scale, dimensions, and total backing pixels", () => {
    const size = boundedCanvasSize(10_000, 8_000, 8, 4);
    expect(size.width).toBeLessThanOrEqual(4_096);
    expect(size.height).toBeLessThanOrEqual(4_096);
    expect(size.width * size.height).toBeLessThanOrEqual(MAX_BACKGROUND_PIXELS);
  });
});

describe("BackgroundEngine", () => {
  it("removes superseded solid and image layers without accumulating DOM", async () => {
    const image = new FakeImage();
    const state = platform({
      createImage: () => image as unknown as HTMLImageElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );

    await engine.replace(solid);
    await engine.replace({ ...solid, preset: "second", color: "#112233" });
    expect(host.children).toHaveLength(1);
    expect(host.children[0]?.style.backgroundColor).toBe("#112233");

    await engine.replace({
      kind: "image",
      preset: "wallpaper",
      shade: 0.2,
      url: "/api/v1/appearance/assets/a/asset",
      fit: "cover",
      position: "center",
    });
    expect(host.children).toEqual([image]);

    await engine.replace(solid);
    expect(host.children).toHaveLength(1);
    expect(host.children[0]?.dataset.backgroundBackend).toBe("solid");
    expect(image.src).toBe("");
    expect(image.parent).toBeUndefined();
  });

  it("keeps the live background while stale image preparation is cancelled", async () => {
    let resolveDecode: () => void = () => {};
    const image = new FakeImage();
    image.decodePromise = new Promise((resolve) => { resolveDecode = resolve; });
    const state = platform({
      createImage: () => image as unknown as HTMLImageElement,
    });
    const host = new FakeHost();
    const shade = new FakeElement();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      shade as unknown as HTMLElement,
      state.platform,
    );

    const pending = engine.replace({
      kind: "image",
      preset: "wallpaper",
      shade: 0.2,
      url: "/api/v1/appearance/assets/a/asset",
      fit: "cover",
      position: "center",
    });
    await expect(engine.replace(solid)).resolves.toBe(true);
    resolveDecode();
    await expect(pending).resolves.toBe(false);
    expect((host.children[0] as FakeElement).dataset.backgroundBackend).toBe("solid");
    expect(shade.style.opacity).toBe("0.4");
    expect(image.src).toBe("");
  });

  it("rejects cross-origin and oversized images without replacing last-good", async () => {
    const image = new FakeImage();
    image.naturalWidth = MAX_BACKGROUND_MEDIA_DIMENSION;
    image.naturalHeight = Math.floor(MAX_BACKGROUND_MEDIA_PIXELS / image.naturalWidth) + 1;
    const state = platform({
      createImage: () => image as unknown as HTMLImageElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(solid);
    const current = host.children[0];
    await expect(engine.replace({
      kind: "image",
      preset: "bad-origin",
      shade: 0,
      url: "https://example.test/background.png",
      fit: "cover",
      position: "center",
    })).rejects.toThrow(/application origin/u);
    await expect(engine.replace({
      kind: "image",
      preset: "too-large",
      shade: 0,
      url: "/too-large.png",
      fit: "cover",
      position: "center",
    })).rejects.toThrow(/pixel limit/u);
    expect(host.children[0]).toBe(current);
    expect(image.src).toBe("");
  });

  it("times out a stalled preparation and releases the detached source", async () => {
    const image = new FakeImage();
    image.decodePromise = new Promise(() => undefined);
    const state = platform({
      createImage: () => image as unknown as HTMLImageElement,
    });
    const engine = new BackgroundEngine(
      new FakeHost() as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    const pending = engine.replace({
      kind: "image",
      preset: "stalled",
      shade: 0.5,
      url: "/stalled.png",
      fit: "cover",
      position: "center",
    });
    expect(runTimer(state)).toBe(BACKGROUND_PREPARATION_TIMEOUT_MS);
    await expect(pending).rejects.toThrow(/timed out/u);
    expect(image.src).toBe("");
  });

  it("uses bounded native video and suspends it for motion, visibility, and BFCache", async () => {
    const video = new FakeVideo();
    const poster = new FakeImage();
    const state = platform({
      createImage: () => poster as unknown as HTMLImageElement,
      createVideo: () => video as unknown as HTMLVideoElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace({
      kind: "video",
      preset: "loop",
      shade: 0.5,
      url: "/video.webm",
      posterUrl: "/poster.png",
      fit: "contain",
      position: "top-left",
      muted: true,
    });
    expect(video).toMatchObject({
      autoplay: false,
      controls: false,
      defaultMuted: true,
      loop: true,
      muted: true,
      playsInline: true,
      preload: "metadata",
    });
    expect(video.plays).toBe(1);
    expect(poster.src).toBe("");

    state.visible = false;
    state.visibility.dispatchEvent(new Event("visibilitychange"));
    expect(video.pauses).toBe(1);
    state.visible = true;
    state.motion.matches = true;
    state.motion.dispatchEvent(new Event("change"));
    expect(video.pauses).toBeGreaterThanOrEqual(2);
    state.motion.matches = false;
    state.motion.dispatchEvent(new Event("change"));
    expect(video.plays).toBe(2);

    state.lifecycle.dispatchEvent(pageTransition("pagehide", true));
    expect(video.pauses).toBeGreaterThanOrEqual(3);
    state.lifecycle.dispatchEvent(pageTransition("pageshow", true));
    expect(video.plays).toBe(3);
    engine.destroy();
    expect(video.src).toBe("");
    expect(video.poster).toBe("");
    expect(video.loads).toBeGreaterThan(0);
  });

  it("rejects oversized decoded video and unloads it", async () => {
    const video = new FakeVideo();
    video.videoWidth = MAX_BACKGROUND_MEDIA_DIMENSION + 1;
    const state = platform({
      createVideo: () => video as unknown as HTMLVideoElement,
    });
    const engine = new BackgroundEngine(
      new FakeHost() as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await expect(engine.replace({
      kind: "video",
      preset: "large",
      shade: 0.5,
      url: "/large.webm",
      fit: "cover",
      position: "center",
      muted: true,
    })).rejects.toThrow(/pixel limit/u);
    expect(video.src).toBe("");
    expect(video.pauses).toBeGreaterThan(0);
  });

  it("revalidates video dimensions after loaded data and clears a prepared poster", async () => {
    const video = new FakeVideo();
    video.readyState = 1;
    const poster = new FakeImage();
    const state = platform({
      createImage: () => poster as unknown as HTMLImageElement,
      createVideo: () => video as unknown as HTMLVideoElement,
    });
    const engine = new BackgroundEngine(
      new FakeHost() as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    const pending = engine.replace({
      kind: "video",
      preset: "adaptive",
      shade: 0.5,
      url: "/adaptive.webm",
      posterUrl: "/poster.png",
      fit: "cover",
      position: "center",
      muted: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    video.videoWidth = MAX_BACKGROUND_MEDIA_DIMENSION + 1;
    video.readyState = 2;
    video.dispatchEvent(new Event("loadeddata"));

    await expect(pending).rejects.toThrow(/pixel limit/u);
    expect(video.src).toBe("");
    expect(video.poster).toBe("");
  });

  it("cancels between video metadata and decoded data without retaining media", async () => {
    const video = new FakeVideo();
    video.readyState = 0;
    const poster = new FakeImage();
    const state = platform({
      createImage: () => poster as unknown as HTMLImageElement,
      createVideo: () => video as unknown as HTMLVideoElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    const pending = engine.replace({
      kind: "video",
      preset: "superseded",
      shade: 0.5,
      url: "/superseded.webm",
      posterUrl: "/poster.png",
      fit: "cover",
      position: "center",
      muted: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    video.readyState = 1;
    video.dispatchEvent(new Event("loadedmetadata"));
    const replacement = engine.replace(solid);

    await expect(replacement).resolves.toBe(true);
    await expect(pending).resolves.toBe(false);
    expect(host.dataset.backgroundBackend).toBe("solid");
    expect(video.src).toBe("");
    expect(video.poster).toBe("");
  });

  it("does not retain a poster when the primary video URL is rejected", async () => {
    const video = new FakeVideo();
    const poster = new FakeImage();
    const state = platform({
      createImage: () => poster as unknown as HTMLImageElement,
      createVideo: () => video as unknown as HTMLVideoElement,
    });
    const engine = new BackgroundEngine(
      new FakeHost() as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );

    await expect(engine.replace({
      kind: "video",
      preset: "foreign",
      shade: 0.5,
      url: "https://example.invalid/video.webm",
      posterUrl: "/poster.png",
      fit: "cover",
      position: "center",
      muted: true,
    })).rejects.toThrow(/application origin/u);

    expect(video.src).toBe("");
    expect(video.poster).toBe("");
    expect(poster.src).toBe("");
  });

  it("falls to the theme solid when video dimensions grow past the runtime cap", async () => {
    const video = new FakeVideo();
    const state = platform({
      createVideo: () => video as unknown as HTMLVideoElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace({
      kind: "video",
      preset: "adaptive",
      shade: 0.5,
      url: "/adaptive.webm",
      fit: "cover",
      position: "center",
      muted: true,
    }, "#123456");
    expect(host.dataset.backgroundBackend).toBe("video");

    video.videoWidth = MAX_BACKGROUND_MEDIA_DIMENSION + 1;
    video.dispatchEvent(new Event("resize"));

    expect(host.dataset.backgroundBackend).toBe("solid");
    expect((host.children[0] as FakeElement).style.backgroundColor).toBe("#123456");
    expect(video.src).toBe("");
    expect(video.pauses).toBeGreaterThan(0);
  });

  it("falls to the theme solid when an active native video errors", async () => {
    const video = new FakeVideo();
    const state = platform({
      createVideo: () => video as unknown as HTMLVideoElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace({
      kind: "video",
      preset: "broken-later",
      shade: 0.5,
      url: "/broken-later.webm",
      fit: "cover",
      position: "center",
      muted: true,
    }, "#654321");

    video.dispatchEvent(new Event("error"));

    expect(host.dataset.backgroundBackend).toBe("solid");
    expect((host.children[0] as FakeElement).style.backgroundColor).toBe("#654321");
    expect(video.src).toBe("");
  });

  it("stages an opaque program frame and commits only after first-frame readiness", async () => {
    const frame = new FakeFrame();
    const state = platform({
      createProgramFrame: () => frame as unknown as HTMLIFrameElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(solid);
    const previous = host.children[0];

    const pending = engine.replace(program("canvas2d"), theme);
    expect(host.children).toEqual([previous, frame]);
    expect(frame.dataset.backgroundStage).toBe("preparing");
    expect(frame.attributes).toMatchObject(new Map([
      ["allow", "webgpu"],
      ["aria-hidden", "true"],
      ["sandbox", "allow-scripts"],
    ]));
    await flushMessages();
    expect(frame.initialization).toMatchObject({
      type: "browser-tty-program-init",
      backend: "canvas2d",
      code: "export default () => ({ frame() {} })",
      motionAllowed: true,
      theme,
      size: {
        width: 1_280,
        height: 720,
        cssWidth: 1_280,
        cssHeight: 720,
        devicePixelRatio: 1,
        renderScale: 1,
      },
    });
    expect(host.children[0]).toBe(previous);

    frame.reply({ type: "ready" });
    await expect(pending).resolves.toBe(true);
    expect(host.children).toEqual([frame]);
    expect(frame.dataset.backgroundStage).toBeUndefined();
    expect(host.dataset).toMatchObject({
      backgroundKind: "program",
      backgroundBackend: "canvas2d",
    });
    await flushMessages();
    expect(frame.received).not.toContainEqual({ type: "motion", allowed: true });
  });

  it("aborts and removes a staged program without disturbing the newer layer", async () => {
    const frame = new FakeFrame();
    const state = platform({
      createProgramFrame: () => frame as unknown as HTMLIFrameElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(solid);

    const pending = engine.replace(program(), theme);
    await flushMessages();
    const replacement = engine.replace({
      ...solid,
      preset: "replacement",
      color: "#112233",
    });

    await expect(replacement).resolves.toBe(true);
    await expect(pending).resolves.toBe(false);
    expect(host.children).toHaveLength(1);
    expect(host.children[0]?.style.backgroundColor).toBe("#112233");
    expect(frame.parent).toBeUndefined();
  });

  it("keeps a disposed program connected and hidden until its hook acknowledges", async () => {
    const frame = new FakeFrame(undefined, false);
    const state = platform({
      createProgramFrame: () => frame as unknown as HTMLIFrameElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    const activation = engine.replace(program(), theme);
    await flushMessages();
    frame.reply({ type: "ready" });
    await expect(activation).resolves.toBe(true);

    await expect(engine.replace(solid)).resolves.toBe(true);
    await flushMessages();
    expect(frame.received).toContainEqual({ type: "dispose" });
    expect(frame.dataset.backgroundStage).toBe("disposing");
    expect(frame.parent).toBe(host);
    expect(host.children).toHaveLength(2);
    expect([...state.timerDelays.values()]).toContain(
      PROGRAM_BACKGROUND_DISPOSE_TIMEOUT_MS,
    );

    frame.reply({ type: "disposed" });
    await flushMessages();
    expect(frame.parent).toBeUndefined();
    expect(host.children).toHaveLength(1);
    expect(state.timerDelays.size).toBe(0);
  });

  it("forcibly removes a program whose dispose hook misses the bound", async () => {
    const frame = new FakeFrame(undefined, false);
    const state = platform({
      createProgramFrame: () => frame as unknown as HTMLIFrameElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    const activation = engine.replace(program(), theme);
    await flushMessages();
    frame.reply({ type: "ready" });
    await activation;

    await engine.replace(solid);
    expect(frame.parent).toBe(host);
    expect(runTimer(state)).toBe(PROGRAM_BACKGROUND_DISPOSE_TIMEOUT_MS);
    expect(frame.parent).toBeUndefined();
    expect(host.children).toHaveLength(1);
  });

  it("keeps last-good on preparation errors and falls to theme solid on active errors", async () => {
    const first = new FakeFrame();
    const second = new FakeFrame();
    const frames = [first, second];
    const state = platform({
      createProgramFrame: () => frames.shift() as unknown as HTMLIFrameElement,
    });
    const host = new FakeHost();
    const runtimeErrors: Error[] = [];
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
      (error) => runtimeErrors.push(error),
    );
    await engine.replace(solid);
    const previous = host.children[0];

    const rejected = engine.replace(program(), theme);
    await flushMessages();
    first.reply({ type: "error", message: "factory failed" });
    await expect(rejected).rejects.toThrow(/factory failed/u);
    expect(host.children).toEqual([previous]);
    expect(runtimeErrors).toEqual([]);

    const accepted = engine.replace(program("webgl2"), theme);
    await flushMessages();
    second.reply({ type: "ready" });
    await expect(accepted).resolves.toBe(true);
    second.reply({ type: "error", message: "context lost" });
    second.reply({ type: "error", message: "duplicate error" });
    await flushMessages();

    expect(host.dataset.backgroundBackend).toBe("solid");
    expect(host.children[0]?.style.backgroundColor).toBe(theme.background);
    expect(second.parent).toBeUndefined();
    expect(runtimeErrors).toHaveLength(1);
    expect(runtimeErrors[0]?.message).toBe("context lost");
  });

  it("preserves a newer staged program when the active program falls back", async () => {
    const active = new FakeFrame();
    const staged = new FakeFrame();
    const frames = [active, staged];
    const state = platform({
      createProgramFrame: () => frames.shift() as unknown as HTMLIFrameElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    const first = engine.replace(program("canvas2d"), theme);
    await flushMessages();
    active.reply({ type: "ready" });
    await first;

    const next = engine.replace({
      ...program("webgpu"),
      preset: "newer-program",
    }, theme);
    await flushMessages();
    expect(staged.dataset.backgroundStage).toBe("preparing");

    active.reply({ type: "error", message: "active context lost" });
    await flushMessages();
    expect(host.dataset.backgroundBackend).toBe("solid");
    expect(staged.parent).toBe(host);
    expect(staged.dataset.backgroundStage).toBe("preparing");

    staged.reply({ type: "ready" });
    await expect(next).resolves.toBe(true);
    await flushMessages();
    expect(host.dataset.backgroundBackend).toBe("webgpu");
    expect(staged.dataset.backgroundStage).toBeUndefined();
    expect(host.children).toEqual([staged]);
  });

  it("bounds program dimensions, repaints resize, and throttles parent-owned FPS", async () => {
    let resize: ResizeObserverCallback = () => undefined;
    const state = platform({
      createResizeObserver: (callback) => {
        resize = callback;
        return { observe() {}, disconnect() {} };
      },
      devicePixelRatio: () => 4,
    });
    state.motion.matches = true;
    const host = new FakeHost();
    host.clientWidth = 8_000;
    host.clientHeight = 6_000;
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(program("webgpu", 5), theme);
    const frame = state.programFrames[0];
    if (frame === undefined) throw new Error("program frame was not created");
    const width = Number(frame.dataset.backgroundWidth);
    const height = Number(frame.dataset.backgroundHeight);
    expect(width).toBeLessThanOrEqual(4_096);
    expect(height).toBeLessThanOrEqual(4_096);
    expect(width * height).toBeLessThanOrEqual(MAX_BACKGROUND_PIXELS);
    expect(state.frames.size).toBe(0);
    await flushMessages();
    expect(frame.initialization).toMatchObject({ motionAllowed: false });
    expect(frame.received).not.toContainEqual({ type: "motion", allowed: false });

    host.clientWidth = 960;
    host.clientHeight = 540;
    resize([], {} as ResizeObserver);
    const resizedWidth = Number(frame.dataset.backgroundWidth);
    const resizedHeight = Number(frame.dataset.backgroundHeight);
    expect(resizedWidth).toBeLessThanOrEqual(4_096);
    expect(resizedHeight).toBeLessThanOrEqual(4_096);
    expect(resizedWidth * resizedHeight).toBeLessThanOrEqual(MAX_BACKGROUND_PIXELS);
    expect(frame.dataset).toMatchObject({
      backgroundFrame: "1",
    });
    await flushMessages();
    expect(frame.received).toContainEqual({
      type: "resize",
      size: expect.objectContaining({ width: resizedWidth, height: resizedHeight }),
    });

    state.motion.matches = false;
    state.motion.dispatchEvent(new Event("change"));
    expect(state.frames.size).toBe(1);
    await flushMessages();
    expect(frame.received).toContainEqual({ type: "motion", allowed: true });
    runFrame(state, 1_000);
    expect(frame.dataset.backgroundFrame).toBe("1");
    expect(runTimer(state)).toBeGreaterThanOrEqual(180);
    runFrame(state, 1_200);
    expect(frame.dataset.backgroundFrame).toBe("2");

    state.visible = false;
    state.visibility.dispatchEvent(new Event("visibilitychange"));
    expect(state.frames.size).toBe(0);
    expect(state.timers.size).toBe(0);
    await flushMessages();
    expect(frame.received).toContainEqual({ type: "motion", allowed: false });
  });

  it("destroys every active resource on a non-persisted pagehide", async () => {
    const video = new FakeVideo();
    const state = platform({
      createVideo: () => video as unknown as HTMLVideoElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace({
      kind: "video",
      preset: "loop",
      shade: 0.5,
      url: "/video.webm",
      fit: "cover",
      position: "center",
      muted: true,
    });
    state.lifecycle.dispatchEvent(pageTransition("pagehide", false));
    expect(host.children).toEqual([]);
    expect(video.src).toBe("");
    expect(video.pauses).toBeGreaterThan(0);
    state.lifecycle.dispatchEvent(pageTransition("pageshow", false));
    await expect(engine.replace(solid)).resolves.toBe(false);
  });
});
