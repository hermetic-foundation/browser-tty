import type { PublicBackground } from "../../shared/appearance-protocol.js";

export type ResolvedBackground = PublicBackground;

export const MAX_BACKGROUND_FPS = 60;
export const MAX_BACKGROUND_RENDER_SCALE = 1;
export const MAX_BACKGROUND_PIXELS = 4_194_304;
const MAX_BACKGROUND_DIMENSION = 4_096;

interface MotionPreference {
  readonly matches: boolean;
  addEventListener(type: "change", listener: EventListener): void;
  removeEventListener(type: "change", listener: EventListener): void;
}

interface VisibilityTarget {
  addEventListener(type: "visibilitychange", listener: EventListener): void;
  removeEventListener(type: "visibilitychange", listener: EventListener): void;
}

interface BackgroundResizeObserver {
  observe(target: Element): void;
  disconnect(): void;
}

export interface BackgroundPlatform {
  readonly origin: string;
  readonly motionPreference: MotionPreference;
  readonly visibilityTarget: VisibilityTarget;
  readonly createCanvas: () => HTMLCanvasElement;
  readonly createImage: () => HTMLImageElement;
  readonly createSolid: () => HTMLDivElement;
  readonly createVideo: () => HTMLVideoElement;
  readonly createResizeObserver: (
    callback: ResizeObserverCallback,
  ) => BackgroundResizeObserver;
  readonly requestFrame: (callback: FrameRequestCallback) => number;
  readonly cancelFrame: (handle: number) => void;
  readonly devicePixelRatio: () => number;
  readonly isVisible: () => boolean;
}

interface PreparedBackground {
  readonly element: HTMLElement;
  readonly backend: "canvas2d" | "image" | "solid" | "video" | "webgl2";
  destroy(): void;
  resize(): void;
  setMotionAllowed(allowed: boolean): void;
}

interface CanvasSize {
  readonly width: number;
  readonly height: number;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

export function boundedCanvasSize(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
  renderScale: number,
): CanvasSize {
  const ratio =
    clamp(Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1, 1, 4) *
    clamp(Number.isFinite(renderScale) ? renderScale : 1, 0.25, 1);
  let width = clamp(Math.floor(Math.max(1, cssWidth) * ratio), 1, MAX_BACKGROUND_DIMENSION);
  let height = clamp(Math.floor(Math.max(1, cssHeight) * ratio), 1, MAX_BACKGROUND_DIMENSION);
  const pixels = width * height;
  if (pixels > MAX_BACKGROUND_PIXELS) {
    const reduction = Math.sqrt(MAX_BACKGROUND_PIXELS / pixels);
    width = Math.max(1, Math.floor(width * reduction));
    height = Math.max(1, Math.floor(height * reduction));
  }
  return { width, height };
}

function browserPlatform(host: HTMLElement): BackgroundPlatform {
  const document = host.ownerDocument;
  const view = document.defaultView;
  if (view === null) throw new Error("The background host has no browser window.");
  return {
    origin: document.location.origin,
    motionPreference: view.matchMedia("(prefers-reduced-motion: reduce)"),
    visibilityTarget: document,
    createCanvas: () => document.createElement("canvas"),
    createImage: () => document.createElement("img"),
    createSolid: () => document.createElement("div"),
    createVideo: () => document.createElement("video"),
    createResizeObserver: (callback) => new view.ResizeObserver(callback),
    requestFrame: (callback) => view.requestAnimationFrame(callback),
    cancelFrame: (handle) => view.cancelAnimationFrame(handle),
    devicePixelRatio: () => view.devicePixelRatio,
    isVisible: () => document.visibilityState === "visible",
  };
}

function assetUrl(value: string, origin: string): string {
  const base = new URL(origin);
  const parsed = new URL(value, base);
  if (
    parsed.origin !== base.origin ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new Error("Background assets must stay on the application origin.");
  }
  return parsed.href;
}

function decorateElement(element: HTMLElement, backend: PreparedBackground["backend"]): void {
  element.className = `terminal-background-media terminal-background-${backend}`;
  element.dataset.backgroundBackend = backend;
  element.setAttribute("aria-hidden", "true");
}

function solidDriver(
  background: Extract<ResolvedBackground, { kind: "solid" }> | {
    readonly color: string;
  },
  platform: BackgroundPlatform,
): PreparedBackground {
  const element = platform.createSolid();
  decorateElement(element, "solid");
  element.style.backgroundColor = background.color;
  return {
    element,
    backend: "solid",
    destroy() {},
    resize() {},
    setMotionAllowed() {},
  };
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Background preparation was superseded.", "AbortError"));
      return;
    }
    signal.addEventListener(
      "abort",
      () => reject(new DOMException("Background preparation was superseded.", "AbortError")),
      { once: true },
    );
  });
}

async function imageDriver(
  background: Extract<ResolvedBackground, { kind: "image" }>,
  platform: BackgroundPlatform,
  signal: AbortSignal,
): Promise<PreparedBackground> {
  const image = platform.createImage();
  decorateElement(image, "image");
  image.alt = "";
  image.draggable = false;
  image.decoding = "async";
  image.style.objectFit = background.fit;
  image.style.objectPosition = background.position.replace("-", " ");
  image.src = assetUrl(background.url, platform.origin);
  try {
    await Promise.race([image.decode(), aborted(signal)]);
  } catch (error) {
    image.removeAttribute("src");
    throw error;
  }
  return {
    element: image,
    backend: "image",
    destroy: () => image.removeAttribute("src"),
    resize() {},
    setMotionAllowed() {},
  };
}

function waitForVideo(video: HTMLVideoElement, signal: AbortSignal): Promise<void> {
  // HAVE_CURRENT_DATA is 2. Avoid reading the browser global so the lifecycle
  // remains straightforward to exercise with DOM-free unit doubles.
  if (video.readyState >= 2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener("loadeddata", onLoaded);
      video.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("The configured background video could not be decoded."));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Background preparation was superseded.", "AbortError"));
    };
    video.addEventListener("loadeddata", onLoaded, { once: true });
    video.addEventListener("error", onError, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    video.load();
  });
}

async function videoDriver(
  background: Extract<ResolvedBackground, { kind: "video" }>,
  platform: BackgroundPlatform,
  signal: AbortSignal,
): Promise<PreparedBackground> {
  const video = platform.createVideo();
  decorateElement(video, "video");
  video.autoplay = false;
  video.controls = false;
  video.defaultMuted = true;
  video.disablePictureInPicture = true;
  video.loop = true;
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.style.objectFit = background.fit;
  video.style.objectPosition = background.position.replace("-", " ");
  if (background.posterUrl !== undefined) {
    video.poster = assetUrl(background.posterUrl, platform.origin);
  }
  video.src = assetUrl(background.url, platform.origin);
  try {
    await waitForVideo(video, signal);
  } catch (error) {
    video.removeAttribute("src");
    video.load();
    throw error;
  }
  return {
    element: video,
    backend: "video",
    destroy() {
      video.pause();
      video.removeAttribute("src");
      video.load();
    },
    resize() {},
    setMotionAllowed(allowed) {
      if (!allowed) {
        video.pause();
        return;
      }
      void video.play().catch(() => undefined);
    },
  };
}

const VERTEX_SHADER = `#version 300 es
precision highp float;
const vec2 p[3] = vec2[3](vec2(-1.0,-1.0),vec2(3.0,-1.0),vec2(-1.0,3.0));
out vec2 uv;
void main(){gl_Position=vec4(p[gl_VertexID],0.0,1.0);uv=p[gl_VertexID]*0.5+0.5;}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 outColor;
uniform vec2 resolution;
uniform float time;
uniform float seed;
void main(){
  vec2 q=(uv-0.5)*vec2(resolution.x/max(resolution.y,1.0),1.0);
  float a=sin(q.x*2.4+time*0.18+seed)*0.5+0.5;
  float b=sin(q.y*3.1-q.x*1.2-time*0.13+seed*1.7)*0.5+0.5;
  float glow=exp(-2.8*abs(q.y-0.22*sin(q.x*2.0+time*0.11+seed)));
  vec3 base=vec3(0.025,0.035,0.075);
  vec3 cyan=vec3(0.08,0.55,0.62);
  vec3 violet=vec3(0.42,0.16,0.65);
  outColor=vec4(base+glow*mix(cyan,violet,a)*mix(0.45,1.0,b),1.0);
}`;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const shader = gl.createShader(type);
  if (shader === null) throw new Error("Unable to allocate an aurora shader.");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    throw new Error("Unable to compile the built-in aurora shader.");
  }
  return shader;
}

interface AnimatedCanvasDriver extends PreparedBackground {
  draw(timeSeconds: number): void;
}

function webGlAurora(
  canvas: HTMLCanvasElement,
  seed: number,
  onLost: () => void,
): AnimatedCanvasDriver | undefined {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    powerPreference: "low-power",
    preserveDrawingBuffer: false,
    stencil: false,
  });
  if (gl === null) return undefined;
  let vertex: WebGLShader | undefined;
  let fragment: WebGLShader | undefined;
  let program: WebGLProgram | null = null;
  try {
    vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    program = gl.createProgram();
    if (program === null) throw new Error("Unable to allocate the aurora program.");
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error("Unable to link the built-in aurora shader.");
    }
  } catch {
    if (program !== null) gl.deleteProgram(program);
    if (vertex !== undefined) gl.deleteShader(vertex);
    if (fragment !== undefined) gl.deleteShader(fragment);
    return undefined;
  }
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  const resolution = gl.getUniformLocation(program, "resolution");
  const time = gl.getUniformLocation(program, "time");
  const seedLocation = gl.getUniformLocation(program, "seed");
  const lost = (event: Event) => {
    event.preventDefault();
    onLost();
  };
  canvas.addEventListener("webglcontextlost", lost);
  decorateElement(canvas, "webgl2");
  return {
    element: canvas,
    backend: "webgl2",
    draw(timeSeconds) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(program);
      gl.uniform2f(resolution, canvas.width, canvas.height);
      gl.uniform1f(time, timeSeconds);
      gl.uniform1f(seedLocation, seed / 0xffff_ffff);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    destroy() {
      canvas.removeEventListener("webglcontextlost", lost);
      gl.deleteProgram(program);
    },
    resize() {},
    setMotionAllowed() {},
  };
}

function canvasAurora(
  canvas: HTMLCanvasElement,
  seed: number,
): AnimatedCanvasDriver | undefined {
  const context = canvas.getContext("2d", { alpha: false });
  if (context === null) return undefined;
  decorateElement(canvas, "canvas2d");
  const phase = (seed / 0xffff_ffff) * Math.PI * 2;
  return {
    element: canvas,
    backend: "canvas2d",
    draw(timeSeconds) {
      const width = canvas.width;
      const height = canvas.height;
      context.globalCompositeOperation = "source-over";
      context.fillStyle = "#070914";
      context.fillRect(0, 0, width, height);
      context.globalCompositeOperation = "screen";
      const points = [
        [0.25 + Math.sin(timeSeconds * 0.11 + phase) * 0.12, 0.38, "#168c9e"],
        [0.7 + Math.cos(timeSeconds * 0.09 + phase) * 0.1, 0.48, "#6b2aa5"],
        [0.5 + Math.sin(timeSeconds * 0.07 + phase * 2) * 0.2, 0.2, "#164c82"],
      ] as const;
      for (const [x, y, color] of points) {
        const radius = Math.max(width, height) * 0.72;
        const gradient = context.createRadialGradient(
          width * x,
          height * y,
          0,
          width * x,
          height * y,
          radius,
        );
        gradient.addColorStop(0, color);
        gradient.addColorStop(1, "#000000");
        context.fillStyle = gradient;
        context.fillRect(0, 0, width, height);
      }
      context.globalCompositeOperation = "source-over";
    },
    destroy() {},
    resize() {},
    setMotionAllowed() {},
  };
}

function animatedDriver(
  driver: AnimatedCanvasDriver,
  background: Extract<ResolvedBackground, { kind: "procedural" }>,
  host: HTMLElement,
  platform: BackgroundPlatform,
): PreparedBackground {
  let frame: number | undefined;
  let allowed = false;
  let lastFrameTimestamp: number | undefined;
  let elapsedMilliseconds = 0;
  let lastDrawMilliseconds = 0;
  let frozenTime = 0;
  const fps = clamp(background.fps, 1, MAX_BACKGROUND_FPS);
  const interval = 1_000 / fps;
  const resize = () => {
    const size = boundedCanvasSize(
      host.clientWidth,
      host.clientHeight,
      platform.devicePixelRatio(),
      clamp(background.renderScale, 0.25, MAX_BACKGROUND_RENDER_SCALE),
    );
    const canvas = driver.element as HTMLCanvasElement;
    if (canvas.width !== size.width) canvas.width = size.width;
    if (canvas.height !== size.height) canvas.height = size.height;
    driver.draw(frozenTime);
  };
  const schedule = () => {
    if (frame === undefined && allowed) frame = platform.requestFrame(onFrame);
  };
  const onFrame = (timestamp: number) => {
    frame = undefined;
    if (!allowed) return;
    if (lastFrameTimestamp === undefined) {
      lastFrameTimestamp = timestamp;
      schedule();
      return;
    }
    elapsedMilliseconds += Math.max(0, timestamp - lastFrameTimestamp);
    lastFrameTimestamp = timestamp;
    if (elapsedMilliseconds - lastDrawMilliseconds >= interval) {
      frozenTime = elapsedMilliseconds / 1_000;
      driver.draw(frozenTime);
      lastDrawMilliseconds = elapsedMilliseconds;
    }
    schedule();
  };
  resize();
  return {
    element: driver.element,
    backend: driver.backend,
    destroy() {
      if (frame !== undefined) platform.cancelFrame(frame);
      frame = undefined;
      driver.destroy();
    },
    resize,
    setMotionAllowed(next) {
      allowed = next;
      if (!allowed) {
        if (frame !== undefined) platform.cancelFrame(frame);
        frame = undefined;
        lastFrameTimestamp = undefined;
        return;
      }
      schedule();
    },
  };
}

export class BackgroundEngine {
  private readonly platform: BackgroundPlatform;
  private readonly resizeObserver: BackgroundResizeObserver;
  private active: PreparedBackground | undefined;
  private pending: AbortController | undefined;
  private generation = 0;
  private destroyed = false;

  public constructor(
    private readonly sourceHost: HTMLElement,
    private readonly shadeElement: HTMLElement,
    platform?: BackgroundPlatform,
  ) {
    this.platform = platform ?? browserPlatform(sourceHost);
    this.platform.visibilityTarget.addEventListener(
      "visibilitychange",
      this.onMotionEnvironmentChange,
    );
    this.platform.motionPreference.addEventListener(
      "change",
      this.onMotionEnvironmentChange,
    );
    this.resizeObserver = this.platform.createResizeObserver(() => {
      this.active?.resize();
    });
    this.resizeObserver.observe(sourceHost);
  }

  public async replace(background: ResolvedBackground): Promise<boolean> {
    if (this.destroyed) return false;
    const generation = ++this.generation;
    this.pending?.abort();
    const controller = new AbortController();
    this.pending = controller;
    try {
      const candidate = await this.prepare(background, controller.signal);
      if (this.destroyed || controller.signal.aborted || generation !== this.generation) {
        candidate.destroy();
        return false;
      }
      const previous = this.active;
      this.sourceHost.replaceChildren(candidate.element);
      this.shadeElement.style.opacity = String(clamp(background.shade, 0, 1));
      this.sourceHost.dataset.backgroundKind = background.kind;
      this.sourceHost.dataset.backgroundBackend = candidate.backend;
      this.active = candidate;
      this.pending = undefined;
      candidate.resize();
      candidate.setMotionAllowed(this.motionAllowed());
      previous?.destroy();
      return true;
    } catch (error) {
      if (this.pending === controller) this.pending = undefined;
      if (
        controller.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return false;
      }
      throw error;
    }
  }

  /** Supersede detached media preparation without disturbing the live layer. */
  public cancelPending(): void {
    if (this.destroyed) return;
    this.generation += 1;
    this.pending?.abort();
    this.pending = undefined;
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation += 1;
    this.pending?.abort();
    this.pending = undefined;
    this.resizeObserver.disconnect();
    this.platform.visibilityTarget.removeEventListener(
      "visibilitychange",
      this.onMotionEnvironmentChange,
    );
    this.platform.motionPreference.removeEventListener(
      "change",
      this.onMotionEnvironmentChange,
    );
    this.active?.destroy();
    this.active = undefined;
    this.sourceHost.replaceChildren();
  }

  private motionAllowed(): boolean {
    return this.platform.isVisible() && !this.platform.motionPreference.matches;
  }

  private readonly onMotionEnvironmentChange = (): void => {
    this.active?.setMotionAllowed(this.motionAllowed());
  };

  private async prepare(
    background: ResolvedBackground,
    signal: AbortSignal,
  ): Promise<PreparedBackground> {
    switch (background.kind) {
      case "solid":
        return solidDriver(background, this.platform);
      case "image":
        return imageDriver(background, this.platform, signal);
      case "video":
        return videoDriver(background, this.platform, signal);
      case "procedural": {
        const canvas = this.platform.createCanvas();
        let driver!: AnimatedCanvasDriver;
        const webgl = webGlAurora(canvas, background.seed, () => {
          if (this.active !== driver) return;
          void this.fallbackFromContextLoss(background, driver);
        });
        if (webgl !== undefined) {
          driver = animatedDriver(
            webgl,
            background,
            this.sourceHost,
            this.platform,
          ) as AnimatedCanvasDriver;
          return driver;
        }
        return this.canvasOrSolid(background);
      }
    }
  }

  private canvasOrSolid(
    background: Extract<ResolvedBackground, { kind: "procedural" }>,
  ): PreparedBackground {
    const canvas = this.platform.createCanvas();
    const canvasDriver = canvasAurora(canvas, background.seed);
    if (canvasDriver !== undefined) {
      return animatedDriver(canvasDriver, background, this.sourceHost, this.platform);
    }
    return solidDriver({ color: "#070914" }, this.platform);
  }

  private async fallbackFromContextLoss(
    background: Extract<ResolvedBackground, { kind: "procedural" }>,
    failed: PreparedBackground,
  ): Promise<void> {
    if (this.destroyed || this.active !== failed) return;
    const fallback = this.canvasOrSolid(background);
    if (this.destroyed || this.active !== failed) {
      fallback.destroy();
      return;
    }
    this.sourceHost.replaceChildren(fallback.element);
    this.sourceHost.dataset.backgroundBackend = fallback.backend;
    this.active = fallback;
    fallback.resize();
    fallback.setMotionAllowed(this.motionAllowed());
    failed.destroy();
  }
}
