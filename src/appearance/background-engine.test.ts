import { describe, expect, it } from "vitest";
import {
  BackgroundEngine,
  MAX_BACKGROUND_PIXELS,
  boundedCanvasSize,
  type BackgroundPlatform,
  type ResolvedBackground,
} from "./background-engine.js";

class FakeElement extends EventTarget {
  public className = "";
  public readonly dataset: Record<string, string> = {};
  public readonly style: Record<string, string> = {};
  public readonly attributes = new Map<string, string>();

  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  public removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "src" && "src" in this) (this as { src: string }).src = "";
  }
}

class FakeImage extends FakeElement {
  public alt = "";
  public decoding = "auto";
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

class FakeGradient {
  public addColorStop(): void {}
}

class FakeCanvas extends FakeElement {
  public width = 300;
  public height = 150;
  public draws = 0;
  public constructor(
    private readonly canvas2d: boolean,
    private readonly webgl?: FakeWebGl,
  ) {
    super();
  }
  public getContext(kind: string): CanvasRenderingContext2D | WebGL2RenderingContext | null {
    if (kind === "webgl2") {
      return (this.webgl ?? null) as unknown as WebGL2RenderingContext | null;
    }
    if (kind !== "2d" || !this.canvas2d) return null;
    return {
      globalCompositeOperation: "source-over",
      fillStyle: "",
      fillRect: () => {
        this.draws += 1;
      },
      createRadialGradient: () => new FakeGradient(),
    } as unknown as CanvasRenderingContext2D;
  }
}

class FakeWebGl {
  public readonly VERTEX_SHADER = 1;
  public readonly FRAGMENT_SHADER = 2;
  public readonly COMPILE_STATUS = 3;
  public readonly LINK_STATUS = 4;
  public readonly TRIANGLES = 5;
  public createShader(): WebGLShader {
    return {} as WebGLShader;
  }
  public shaderSource(): void {}
  public compileShader(): void {}
  public getShaderParameter(): boolean {
    return true;
  }
  public deleteShader(): void {}
  public createProgram(): WebGLProgram {
    return {} as WebGLProgram;
  }
  public attachShader(): void {}
  public linkProgram(): void {}
  public getProgramParameter(): boolean {
    return true;
  }
  public deleteProgram(): void {}
  public getUniformLocation(): WebGLUniformLocation {
    return {} as WebGLUniformLocation;
  }
  public viewport(): void {}
  public useProgram(): void {}
  public uniform2f(): void {}
  public uniform1f(): void {}
  public drawArrays(): void {}
}

class FakeHost extends FakeElement {
  public clientHeight = 720;
  public clientWidth = 1280;
  public children: unknown[] = [];
  public replaceChildren(...nodes: unknown[]): void {
    this.children = nodes;
  }
}

class MotionPreference extends EventTarget {
  public matches = false;
}

function platform(overrides: Partial<BackgroundPlatform> = {}): {
  readonly frames: Map<number, FrameRequestCallback>;
  readonly motion: MotionPreference;
  readonly platform: BackgroundPlatform;
  readonly visibility: EventTarget;
  visible: boolean;
} {
  const motion = new MotionPreference();
  const visibility = new EventTarget();
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  const state = {
    frames,
    motion,
    visibility,
    visible: true,
    platform: undefined as unknown as BackgroundPlatform,
  };
  state.platform = {
    origin: "http://127.0.0.1:3000",
    motionPreference: motion,
    visibilityTarget: visibility,
    createCanvas: () => new FakeCanvas(false) as unknown as HTMLCanvasElement,
    createImage: () => new FakeImage() as unknown as HTMLImageElement,
    createSolid: () => new FakeElement() as unknown as HTMLDivElement,
    createVideo: () => new FakeVideo() as unknown as HTMLVideoElement,
    createResizeObserver: () => ({ observe() {}, disconnect() {} }),
    requestFrame: (callback) => {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    },
    cancelFrame: (id) => frames.delete(id),
    devicePixelRatio: () => 1,
    isVisible: () => state.visible,
    ...overrides,
  };
  return state;
}

function runFrame(
  frames: Map<number, FrameRequestCallback>,
  timestamp: number,
): void {
  const entry = frames.entries().next().value as
    | [number, FrameRequestCallback]
    | undefined;
  if (entry === undefined) throw new Error("No animation frame is pending.");
  frames.delete(entry[0]);
  entry[1](timestamp);
}

const solid: ResolvedBackground = {
  kind: "solid",
  preset: "night",
  shade: 0.4,
  color: "#010203",
};

describe("boundedCanvasSize", () => {
  it("caps scale, dimensions, and total backing pixels", () => {
    const size = boundedCanvasSize(10_000, 8_000, 8, 4);
    expect(size.width).toBeLessThanOrEqual(4_096);
    expect(size.height).toBeLessThanOrEqual(4_096);
    expect(size.width * size.height).toBeLessThanOrEqual(MAX_BACKGROUND_PIXELS);
  });
});

describe("BackgroundEngine", () => {
  it("keeps the live background while stale image preparation is cancelled", async () => {
    let resolveDecode!: () => void;
    const image = new FakeImage();
    image.decodePromise = new Promise((resolve) => {
      resolveDecode = resolve;
    });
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

  it("rejects cross-origin media without replacing the current source", async () => {
    const state = platform();
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(solid);
    const current = host.children[0];
    await expect(
      engine.replace({
        kind: "image",
        preset: "bad",
        shade: 0,
        url: "https://example.test/background.png",
        fit: "cover",
        position: "center",
      }),
    ).rejects.toThrow(/application origin/u);
    expect(host.children[0]).toBe(current);
  });

  it("uses a native muted looping video and pauses it with the page", async () => {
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
      posterUrl: "/poster.png",
      fit: "contain",
      position: "top-left",
      muted: true,
    });
    expect(video.muted).toBe(true);
    expect(video.defaultMuted).toBe(true);
    expect(video.loop).toBe(true);
    expect(video.playsInline).toBe(true);
    expect(video.controls).toBe(false);
    expect(video.plays).toBe(1);
    state.visible = false;
    state.visibility.dispatchEvent(new Event("visibilitychange"));
    expect(video.pauses).toBe(1);
    state.visible = true;
    state.motion.matches = true;
    state.visibility.dispatchEvent(new Event("visibilitychange"));
    state.motion.dispatchEvent(new Event("change"));
    expect(video.pauses).toBeGreaterThanOrEqual(2);
    state.motion.matches = false;
    state.motion.dispatchEvent(new Event("change"));
    expect(video.plays).toBe(2);
    engine.destroy();
    expect(video.pauses).toBeGreaterThanOrEqual(3);
  });

  it("falls from unavailable WebGL2 to bounded deterministic Canvas2D", async () => {
    const canvases = [new FakeCanvas(false), new FakeCanvas(true)];
    const state = platform({
      createCanvas: () => canvases.shift() as unknown as HTMLCanvasElement,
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
    await engine.replace({
      kind: "procedural",
      preset: "aurora",
      shade: 0.3,
      seed: 42,
      fps: 60,
      renderScale: 1,
    });
    const canvas = host.children[0] as FakeCanvas;
    expect(canvas.dataset.backgroundBackend).toBe("canvas2d");
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(MAX_BACKGROUND_PIXELS);
    expect(canvas.draws).toBeGreaterThan(0);
    expect(state.frames.size).toBe(0);
  });

  it("still falls back after an unrelated pending update is cancelled", async () => {
    const webglCanvas = new FakeCanvas(false, new FakeWebGl());
    const canvasFallback = new FakeCanvas(true);
    const canvases = [webglCanvas, canvasFallback];
    const state = platform({
      createCanvas: () => canvases.shift() as unknown as HTMLCanvasElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace({
      kind: "procedural",
      preset: "aurora",
      shade: 0.3,
      seed: 7,
      fps: 30,
      renderScale: 0.5,
    });
    expect(host.dataset.backgroundBackend).toBe("webgl2");

    engine.cancelPending();
    webglCanvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    expect(host.dataset.backgroundBackend).toBe("canvas2d");
  });

  it("uses solid fallback and removes listeners and content on destroy", async () => {
    const state = platform({
      createCanvas: () => new FakeCanvas(false) as unknown as HTMLCanvasElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace({
      kind: "procedural",
      preset: "aurora",
      shade: 0.8,
      seed: 0,
      fps: 30,
      renderScale: 0.5,
    });
    expect((host.children[0] as FakeElement).dataset.backgroundBackend).toBe("solid");
    engine.destroy();
    expect(host.children).toEqual([]);
  });

  it("caps procedural draws by FPS and freezes elapsed time while hidden", async () => {
    const canvases = [new FakeCanvas(false), new FakeCanvas(true)];
    const state = platform({
      createCanvas: () => canvases.shift() as unknown as HTMLCanvasElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace({
      kind: "procedural",
      preset: "aurora",
      shade: 0.5,
      seed: 1,
      fps: 10,
      renderScale: 0.5,
    });
    const canvas = host.children[0] as FakeCanvas;
    const initialDraws = canvas.draws;
    runFrame(state.frames, 1_000);
    runFrame(state.frames, 1_050);
    expect(canvas.draws).toBe(initialDraws);
    runFrame(state.frames, 1_100);
    expect(canvas.draws).toBeGreaterThan(initialDraws);
    const beforeHide = canvas.draws;

    state.visible = false;
    state.visibility.dispatchEvent(new Event("visibilitychange"));
    expect(state.frames.size).toBe(0);
    state.visible = true;
    state.visibility.dispatchEvent(new Event("visibilitychange"));
    runFrame(state.frames, 20_000);
    expect(canvas.draws).toBe(beforeHide);
    runFrame(state.frames, 20_050);
    expect(canvas.draws).toBe(beforeHide);
    runFrame(state.frames, 20_100);
    expect(canvas.draws).toBeGreaterThan(beforeHide);
  });
});
