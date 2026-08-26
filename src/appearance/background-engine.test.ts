import { describe, expect, it } from "vitest";
import {
  BACKGROUND_PREPARATION_TIMEOUT_MS,
  BackgroundEngine,
  MAX_BACKGROUND_MEDIA_DIMENSION,
  MAX_BACKGROUND_MEDIA_PIXELS,
  MAX_BACKGROUND_PIXELS,
  boundedCanvasSize,
  type BackgroundGpu,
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

class FakeGradient {
  public addColorStop(): void {}
}

class FakeWebGl {
  public readonly VERTEX_SHADER = 1;
  public readonly FRAGMENT_SHADER = 2;
  public readonly COMPILE_STATUS = 3;
  public readonly LINK_STATUS = 4;
  public readonly TRIANGLES = 5;
  public deletedPrograms = 0;
  public draws = 0;
  public lost = false;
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
  public deleteProgram(): void {
    this.deletedPrograms += 1;
  }
  public getUniformLocation(): WebGLUniformLocation {
    return {} as WebGLUniformLocation;
  }
  public viewport(): void {}
  public useProgram(): void {}
  public uniform2f(): void {}
  public uniform1f(): void {}
  public drawArrays(): void {
    this.draws += 1;
  }
  public isContextLost(): boolean {
    return this.lost;
  }
  public getExtension(name: string): { loseContext(): void } | null {
    return name === "WEBGL_lose_context"
      ? { loseContext: () => { this.lost = true; } }
      : null;
  }
}

interface FakeGpuContext {
  context: {
    configure(descriptor: object): void;
    unconfigure(): void;
    getCurrentTexture(): { createView(): object };
  };
  configureCalls: object[];
  unconfigures: number;
}

function fakeGpuContext(onConfigure: () => void = () => undefined): FakeGpuContext {
  const state: FakeGpuContext = {
    configureCalls: [],
    unconfigures: 0,
    context: undefined as never,
  };
  state.context = {
    configure: (descriptor: object) => {
      state.configureCalls.push(descriptor);
      onConfigure();
    },
    unconfigure: () => { state.unconfigures += 1; },
    getCurrentTexture: () => ({ createView: () => ({}) }),
  };
  return state;
}

class FakeCanvas extends FakeElement {
  public width = 300;
  public height = 150;
  public draws = 0;
  public throwOnFill = false;
  public readonly requestedContexts: string[] = [];
  public constructor(
    private readonly canvas2d: boolean,
    private readonly webgl?: FakeWebGl,
    private readonly gpuContext?: FakeGpuContext,
  ) {
    super();
  }
  public getContext(kind: string): unknown {
    this.requestedContexts.push(kind);
    if (kind === "webgpu") return this.gpuContext?.context ?? null;
    if (kind === "webgl2") return this.webgl ?? null;
    if (kind !== "2d" || !this.canvas2d) return null;
    return {
      globalCompositeOperation: "source-over",
      fillStyle: "",
      fillRect: () => {
        if (this.throwOnFill) throw new Error("2D context lost");
        this.draws += 1;
      },
      createRadialGradient: () => new FakeGradient(),
    } as unknown as CanvasRenderingContext2D;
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

class MotionPreference extends EventTarget {
  public matches = false;
}

interface PlatformState {
  readonly frames: Map<number, FrameRequestCallback>;
  readonly lifecycle: EventTarget;
  readonly motion: MotionPreference;
  readonly platform: BackgroundPlatform;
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
  let nextHandle = 1;
  const state = {
    frames,
    lifecycle,
    motion,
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
    createCanvas: () => new FakeCanvas(false) as unknown as HTMLCanvasElement,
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

function procedural(
  backend: "auto" | "canvas2d" | "webgl2" | "webgpu" = "auto",
  fps = 30,
): ResolvedBackground {
  return {
    kind: "procedural",
    preset: `aurora-${backend}`,
    scene: "aurora",
    backend,
    shade: 0.3,
    seed: 42,
    fps,
    renderScale: 1,
  };
}

interface FakeGpuState {
  gpu: BackgroundGpu;
  readonly requestDeviceDescriptors: object[];
  readonly requestAdapterOptions: object[];
  readonly writes: Float32Array[];
  bufferDestroys: number;
  deviceDestroys: number;
  draws: number;
  resolveLost(): void;
  submits: number;
}

function fakeGpu(): FakeGpuState {
  let resolveLost: () => void = () => {};
  const lost = new Promise<void>((resolve) => { resolveLost = resolve; });
  const state: FakeGpuState = {
    gpu: undefined as never,
    requestAdapterOptions: [],
    requestDeviceDescriptors: [],
    writes: [],
    bufferDestroys: 0,
    deviceDestroys: 0,
    draws: 0,
    submits: 0,
    resolveLost,
  };
  const buffer = { destroy: () => { state.bufferDestroys += 1; } };
  const pipeline = { getBindGroupLayout: () => ({}) };
  const device = {
    lost,
    queue: {
      writeBuffer: (_buffer: object, _offset: number, data: Float32Array) => {
        state.writes.push(new Float32Array(data));
      },
      submit: () => { state.submits += 1; },
    },
    createShaderModule: () => ({
      getCompilationInfo: async () => ({ messages: [] }),
    }),
    createRenderPipelineAsync: async () => pipeline,
    createBuffer: () => buffer,
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({
        setPipeline() {},
        setBindGroup() {},
        draw: () => { state.draws += 1; },
        end() {},
      }),
      finish: () => ({}),
    }),
    destroy: () => { state.deviceDestroys += 1; },
  };
  const adapter = {
    requestDevice: async (descriptor: object) => {
      state.requestDeviceDescriptors.push(descriptor);
      return device;
    },
  };
  state.gpu = {
    getPreferredCanvasFormat: () => "bgra8unorm",
    requestAdapter: async (options: { readonly powerPreference: "low-power" }) => {
      state.requestAdapterOptions.push(options);
      return adapter as never;
    },
  };
  return state;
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

  it("honors an explicit Canvas2D backend and uses the theme solid fallback", async () => {
    const canvas = new FakeCanvas(true);
    const unavailable = new FakeCanvas(false);
    const canvases = [canvas, unavailable];
    const state = platform({
      createCanvas: () => canvases.shift() as unknown as HTMLCanvasElement,
    });
    state.motion.matches = true;
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(procedural("canvas2d"), "#123456");
    expect(host.dataset.backgroundBackend).toBe("canvas2d");
    expect(canvas.requestedContexts).toEqual(["2d"]);
    expect(canvas.draws).toBeGreaterThan(0);

    await engine.replace(procedural("canvas2d"), "#123456");
    expect(host.dataset.backgroundBackend).toBe("solid");
    expect((host.children[0] as FakeElement).style.backgroundColor).toBe("#123456");
  });

  it("creates a bounded low-power WebGPU surface without optional features", async () => {
    const gpu = fakeGpu();
    const context = fakeGpuContext();
    const canvas = new FakeCanvas(false, undefined, context);
    const state = platform({
      gpu: gpu.gpu,
      createCanvas: () => canvas as unknown as HTMLCanvasElement,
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
    await engine.replace(procedural("webgpu"));
    expect(host.dataset.backgroundBackend).toBe("webgpu");
    expect(gpu.requestAdapterOptions).toEqual([{ powerPreference: "low-power" }]);
    expect(gpu.requestDeviceDescriptors).toEqual([{
      requiredFeatures: [],
      requiredLimits: {},
    }]);
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(MAX_BACKGROUND_PIXELS);
    expect(canvas.width).toBeLessThanOrEqual(4_096);
    expect(canvas.height).toBeLessThanOrEqual(4_096);
    expect(gpu.draws).toBeGreaterThan(0);
    expect(context.configureCalls.length).toBeGreaterThan(0);
    engine.destroy();
    expect(gpu.bufferDestroys).toBe(1);
    expect(gpu.deviceDestroys).toBe(1);
    expect(context.unconfigures).toBe(1);
  });

  it("falls from unavailable WebGPU through WebGL2 to Canvas2D", async () => {
    const gl = new FakeWebGl();
    const webglCanvas = new FakeCanvas(false, gl);
    const canvasFallback = new FakeCanvas(true);
    const canvases = [new FakeCanvas(false), webglCanvas, canvasFallback];
    const state = platform({
      gpu: {
        getPreferredCanvasFormat: () => "bgra8unorm",
        requestAdapter: async () => null,
      },
      createCanvas: () => canvases.shift() as unknown as HTMLCanvasElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(procedural("auto"));
    expect(host.dataset.backgroundBackend).toBe("webgl2");

    const contextLost = new Event("webglcontextlost", { cancelable: true });
    webglCanvas.dispatchEvent(contextLost);
    expect(contextLost.defaultPrevented).toBe(false);
    await Promise.resolve();
    expect(host.dataset.backgroundBackend).toBe("canvas2d");
    expect(gl.deletedPrograms).toBe(1);
    expect(canvasFallback.draws).toBeGreaterThan(0);
  });

  it("treats a legacy procedural snapshot as automatic backend selection", async () => {
    const canvasFallback = new FakeCanvas(true);
    const canvases = [
      new FakeCanvas(false),
      new FakeCanvas(false),
      canvasFallback,
    ];
    const state = platform({
      createCanvas: () => canvases.shift() as unknown as HTMLCanvasElement,
    });
    state.motion.matches = true;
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
    expect(host.dataset.backgroundBackend).toBe("canvas2d");
    expect(canvasFallback.draws).toBeGreaterThan(0);
  });

  it("chains device and context loss through WebGL2 to Canvas2D", async () => {
    const gpu = fakeGpu();
    const gpuContext = fakeGpuContext();
    const gl = new FakeWebGl();
    const webglCanvas = new FakeCanvas(false, gl);
    const canvasFallback = new FakeCanvas(true);
    const canvases = [
      new FakeCanvas(false, undefined, gpuContext),
      webglCanvas,
      canvasFallback,
    ];
    const state = platform({
      gpu: gpu.gpu,
      createCanvas: () => canvases.shift() as unknown as HTMLCanvasElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(procedural("webgpu"));
    expect(host.dataset.backgroundBackend).toBe("webgpu");
    gpu.resolveLost();
    await Promise.resolve();
    await Promise.resolve();
    expect(host.dataset.backgroundBackend).toBe("webgl2");
    expect(gpu.bufferDestroys).toBe(1);
    expect(gpu.deviceDestroys).toBe(1);
    expect(gpuContext.unconfigures).toBe(1);

    const contextLost = new Event("webglcontextlost", { cancelable: true });
    webglCanvas.dispatchEvent(contextLost);
    expect(contextLost.defaultPrevented).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(host.dataset.backgroundBackend).toBe("canvas2d");
    expect(gl.deletedPrograms).toBe(1);
    expect(canvasFallback.draws).toBeGreaterThan(0);
  });

  it("never activates a WebGPU device lost during the activation handoff", async () => {
    const gpu = fakeGpu();
    let lossQueued = false;
    const gpuContext = fakeGpuContext(() => {
      if (lossQueued) return;
      lossQueued = true;
      queueMicrotask(() => gpu.resolveLost());
    });
    const canvasFallback = new FakeCanvas(true);
    const canvases = [
      new FakeCanvas(false, undefined, gpuContext),
      new FakeCanvas(false),
      canvasFallback,
    ];
    const state = platform({
      gpu: gpu.gpu,
      createCanvas: () => canvases.shift() as unknown as HTMLCanvasElement,
    });
    state.motion.matches = true;
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );

    await expect(engine.replace(procedural("webgpu"))).resolves.toBe(true);

    expect(host.dataset.backgroundBackend).toBe("canvas2d");
    expect((host.children[0] as FakeElement).dataset.backgroundBackend).toBe(
      "canvas2d",
    );
    expect(canvasFallback.draws).toBeGreaterThan(0);
    expect(gpu.bufferDestroys).toBe(1);
    expect(gpu.deviceDestroys).toBe(1);
    expect(gpuContext.unconfigures).toBe(1);
  });

  it("throttles low-FPS animation without polling every display frame", async () => {
    const canvas = new FakeCanvas(true);
    const state = platform({
      createCanvas: () => canvas as unknown as HTMLCanvasElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(procedural("canvas2d", 5));
    const initialDraws = canvas.draws;
    expect(state.frames.size).toBe(1);
    runFrame(state, 1_000);
    expect(canvas.draws).toBe(initialDraws);
    expect(state.frames.size).toBe(0);
    expect(runTimer(state)).toBeGreaterThanOrEqual(180);
    expect(state.frames.size).toBe(1);
    runFrame(state, 1_200);
    expect(canvas.draws).toBeGreaterThan(initialDraws);

    state.visible = false;
    state.visibility.dispatchEvent(new Event("visibilitychange"));
    expect(state.frames.size).toBe(0);
    expect(state.timers.size).toBe(0);
    state.visible = true;
    state.motion.matches = true;
    state.visibility.dispatchEvent(new Event("visibilitychange"));
    expect(state.frames.size).toBe(0);
  });

  it("repaints a resized procedural canvas while motion stays reduced", async () => {
    const canvas = new FakeCanvas(true);
    let resize: ResizeObserverCallback = () => undefined;
    const state = platform({
      createCanvas: () => canvas as unknown as HTMLCanvasElement,
      createResizeObserver: (callback) => {
        resize = callback;
        return { observe() {}, disconnect() {} };
      },
    });
    state.motion.matches = true;
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(procedural("canvas2d"));
    const initialDraws = canvas.draws;

    host.clientWidth = 960;
    host.clientHeight = 540;
    resize([], {} as ResizeObserver);

    expect(canvas.draws).toBeGreaterThan(initialDraws);
    expect(state.frames.size).toBe(0);
    engine.destroy();
  });

  it("falls from a runtime Canvas2D draw failure to the theme solid", async () => {
    const canvas = new FakeCanvas(true);
    const state = platform({
      createCanvas: () => canvas as unknown as HTMLCanvasElement,
    });
    const host = new FakeHost();
    const engine = new BackgroundEngine(
      host as unknown as HTMLElement,
      new FakeElement() as unknown as HTMLElement,
      state.platform,
    );
    await engine.replace(procedural("canvas2d", 60), "#123456");
    expect(host.dataset.backgroundBackend).toBe("canvas2d");

    canvas.throwOnFill = true;
    runFrame(state, 1_000);
    runFrame(state, 1_020);
    await Promise.resolve();
    await Promise.resolve();

    expect(host.dataset.backgroundBackend).toBe("solid");
    expect((host.children[0] as FakeElement).style.backgroundColor).toBe("#123456");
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
