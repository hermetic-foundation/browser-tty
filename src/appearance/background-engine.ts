import type {
  PublicBackground,
  PublicProfileBackground,
} from "../../shared/appearance-protocol.js";
import {
  MAX_BACKGROUND_MEDIA_DIMENSION,
  MAX_BACKGROUND_MEDIA_PIXELS,
} from "../../shared/appearance-limits.js";

export {
  MAX_BACKGROUND_MEDIA_DIMENSION,
  MAX_BACKGROUND_MEDIA_PIXELS,
} from "../../shared/appearance-limits.js";

export type ResolvedBackground = PublicBackground | PublicProfileBackground;

export const MAX_BACKGROUND_FPS = 60;
export const MAX_BACKGROUND_RENDER_SCALE = 1;
export const MAX_BACKGROUND_PIXELS = 4_194_304;
export const BACKGROUND_PREPARATION_TIMEOUT_MS = 10_000;

const MAX_BACKGROUND_DIMENSION = 4_096;
const LOW_FPS_TIMER_THRESHOLD_MILLISECONDS = 40;
const FRAME_BUDGET_MILLISECONDS = 17;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;

type ProceduralBackground = Extract<ResolvedBackground, { kind: "procedural" }>;
type ProceduralBackend = "canvas2d" | "webgl2" | "webgpu";
type BackgroundBackend = ProceduralBackend | "image" | "solid" | "video";

interface MotionPreference {
  readonly matches: boolean;
  addEventListener(type: "change", listener: EventListener): void;
  removeEventListener(type: "change", listener: EventListener): void;
}

interface VisibilityTarget {
  addEventListener(type: "visibilitychange", listener: EventListener): void;
  removeEventListener(type: "visibilitychange", listener: EventListener): void;
}

interface PageLifecycleTarget {
  addEventListener(type: "pagehide" | "pageshow", listener: EventListener): void;
  removeEventListener(type: "pagehide" | "pageshow", listener: EventListener): void;
}

interface BackgroundResizeObserver {
  observe(target: Element): void;
  disconnect(): void;
}

interface StructuralGpuAdapter {
  requestDevice(descriptor?: {
    readonly requiredFeatures?: readonly never[];
    readonly requiredLimits?: Readonly<Record<string, never>>;
  }): Promise<StructuralGpuDevice>;
}

interface StructuralGpuShaderModule {
  getCompilationInfo?(): Promise<{
    readonly messages: readonly { readonly type: string }[];
  }>;
}

interface StructuralGpuBuffer {
  destroy(): void;
}

interface StructuralGpuRenderPipeline {
  getBindGroupLayout(index: number): unknown;
}

interface StructuralGpuRenderPass {
  setPipeline(pipeline: StructuralGpuRenderPipeline): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  draw(vertexCount: number): void;
  end(): void;
}

interface StructuralGpuCommandEncoder {
  beginRenderPass(descriptor: object): StructuralGpuRenderPass;
  finish(): unknown;
}

interface StructuralGpuDevice {
  readonly lost: Promise<unknown>;
  readonly queue: {
    writeBuffer(
      buffer: StructuralGpuBuffer,
      bufferOffset: number,
      data: ArrayBufferView,
    ): void;
    submit(commands: readonly unknown[]): void;
  };
  createShaderModule(descriptor: { readonly code: string }): StructuralGpuShaderModule;
  createRenderPipelineAsync(descriptor: object): Promise<StructuralGpuRenderPipeline>;
  createBuffer(descriptor: {
    readonly size: number;
    readonly usage: number;
  }): StructuralGpuBuffer;
  createBindGroup(descriptor: object): unknown;
  createCommandEncoder(): StructuralGpuCommandEncoder;
  destroy(): void;
}

interface StructuralGpuCanvasContext {
  configure(descriptor: {
    readonly alphaMode: "opaque";
    readonly device: StructuralGpuDevice;
    readonly format: string;
  }): void;
  unconfigure?(): void;
  getCurrentTexture(): { createView(): unknown };
}

export interface BackgroundGpu {
  getPreferredCanvasFormat(): string;
  requestAdapter(options: {
    readonly powerPreference: "low-power";
  }): Promise<StructuralGpuAdapter | null>;
}

export interface BackgroundPlatform {
  readonly origin: string;
  readonly motionPreference: MotionPreference;
  readonly visibilityTarget: VisibilityTarget;
  readonly pageLifecycleTarget?: PageLifecycleTarget;
  readonly gpu?: BackgroundGpu;
  readonly createCanvas: () => HTMLCanvasElement;
  readonly createImage: () => HTMLImageElement;
  readonly createSolid: () => HTMLDivElement;
  readonly createVideo: () => HTMLVideoElement;
  readonly createResizeObserver: (
    callback: ResizeObserverCallback,
  ) => BackgroundResizeObserver;
  readonly requestFrame: (callback: FrameRequestCallback) => number;
  readonly cancelFrame: (handle: number) => void;
  readonly setTimer?: (callback: () => void, milliseconds: number) => number;
  readonly clearTimer?: (handle: number) => void;
  readonly devicePixelRatio: () => number;
  readonly isVisible: () => boolean;
}

interface PreparedBackground {
  readonly element: HTMLElement;
  readonly backend: BackgroundBackend;
  /** Complete the no-await handoff into `active`; false requests fallback. */
  activate?(): boolean;
  prepareFallback?(): Promise<PreparedBackground>;
  destroy(): void;
  resize(): void;
  setMotionAllowed(allowed: boolean): void;
}

interface AnimatedCanvasDriver extends PreparedBackground {
  readonly backend: ProceduralBackend;
  draw(timeSeconds: number): void;
}

interface CanvasSize {
  readonly width: number;
  readonly height: number;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function setPlatformTimer(
  platform: BackgroundPlatform,
  callback: () => void,
  milliseconds: number,
): number {
  return platform.setTimer?.(callback, milliseconds) ??
    (globalThis.setTimeout(callback, milliseconds) as unknown as number);
}

function clearPlatformTimer(platform: BackgroundPlatform, handle: number): void {
  if (platform.clearTimer !== undefined) platform.clearTimer(handle);
  else globalThis.clearTimeout(handle);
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
  let width = clamp(
    Math.floor(Math.max(1, cssWidth) * ratio),
    1,
    MAX_BACKGROUND_DIMENSION,
  );
  let height = clamp(
    Math.floor(Math.max(1, cssHeight) * ratio),
    1,
    MAX_BACKGROUND_DIMENSION,
  );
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
  const gpu = (view.navigator as Navigator & { readonly gpu?: BackgroundGpu }).gpu;
  return {
    origin: document.location.origin,
    motionPreference: view.matchMedia("(prefers-reduced-motion: reduce)"),
    visibilityTarget: document,
    pageLifecycleTarget: view,
    ...(gpu === undefined ? {} : { gpu }),
    createCanvas: () => document.createElement("canvas"),
    createImage: () => document.createElement("img"),
    createSolid: () => document.createElement("div"),
    createVideo: () => document.createElement("video"),
    createResizeObserver: (callback) => new view.ResizeObserver(callback),
    requestFrame: (callback) => view.requestAnimationFrame(callback),
    cancelFrame: (handle) => view.cancelAnimationFrame(handle),
    setTimer: (callback, milliseconds) => view.setTimeout(callback, milliseconds),
    clearTimer: (handle) => view.clearTimeout(handle),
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

function decorateElement(element: HTMLElement, backend: BackgroundBackend): void {
  element.className = `terminal-background-media terminal-background-${backend}`;
  element.dataset.backgroundBackend = backend;
  element.setAttribute("aria-hidden", "true");
}

function solidDriver(
  color: string,
  platform: BackgroundPlatform,
): PreparedBackground {
  const element = platform.createSolid();
  decorateElement(element, "solid");
  element.style.backgroundColor = color;
  return {
    element,
    backend: "solid",
    destroy() {},
    resize() {},
    setMotionAllowed() {},
  };
}

function abortError(): DOMException {
  return new DOMException("Background preparation was superseded.", "AbortError");
}

function raceAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function validateMediaDimensions(
  width: number,
  height: number,
  description: string,
): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_BACKGROUND_MEDIA_DIMENSION ||
    height > MAX_BACKGROUND_MEDIA_DIMENSION ||
    width * height > MAX_BACKGROUND_MEDIA_PIXELS
  ) {
    throw new Error(
      `${description} exceeds the supported decoded dimensions or pixel limit.`,
    );
  }
}

async function decodeImage(
  image: HTMLImageElement,
  signal: AbortSignal,
  description: string,
): Promise<void> {
  await raceAbort(image.decode(), signal);
  validateMediaDimensions(image.naturalWidth, image.naturalHeight, description);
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
    await decodeImage(image, signal, "The configured background image");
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

function waitForVideoState(
  video: HTMLVideoElement,
  signal: AbortSignal,
  readyState: number,
  eventName: "loadeddata" | "loadedmetadata",
): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  if (video.readyState >= readyState) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener(eventName, onLoaded);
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
      reject(abortError());
    };
    video.addEventListener(eventName, onLoaded, { once: true });
    video.addEventListener("error", onError, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    video.load();
  });
}

async function validatePoster(
  url: string,
  platform: BackgroundPlatform,
  signal: AbortSignal,
): Promise<string> {
  const resolved = assetUrl(url, platform.origin);
  const probe = platform.createImage();
  probe.decoding = "async";
  probe.src = resolved;
  try {
    await decodeImage(probe, signal, "The configured background video poster");
    return resolved;
  } finally {
    probe.removeAttribute("src");
  }
}

async function videoDriver(
  background: Extract<ResolvedBackground, { kind: "video" }>,
  platform: BackgroundPlatform,
  signal: AbortSignal,
  onInvalidDimensions: () => void,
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
  video.preload = "metadata";
  video.style.objectFit = background.fit;
  video.style.objectPosition = background.position.replace("-", " ");
  try {
    // Resolve the primary URL before retaining a decoded poster. Both
    // assignments live inside the cleanup boundary so malformed URLs and
    // rapid cancellation cannot strand detached media resources.
    const resolvedVideoUrl = assetUrl(background.url, platform.origin);
    if (background.posterUrl !== undefined) {
      video.poster = await validatePoster(background.posterUrl, platform, signal);
    }
    video.src = resolvedVideoUrl;
    // Inspect metadata before asking the browser to allocate decoded frames.
    await waitForVideoState(video, signal, 1, "loadedmetadata");
    validateMediaDimensions(
      video.videoWidth,
      video.videoHeight,
      "The configured background video",
    );
    video.preload = "auto";
    await waitForVideoState(video, signal, 2, "loadeddata");
    validateMediaDimensions(
      video.videoWidth,
      video.videoHeight,
      "The configured background video",
    );
    video.preload = "metadata";
  } catch (error) {
    video.pause();
    video.removeAttribute("src");
    video.removeAttribute("poster");
    video.load();
    throw error;
  }
  let failed = false;
  const fail = () => {
    if (failed) return;
    failed = true;
    video.pause();
    video.removeAttribute("src");
    video.removeAttribute("poster");
    video.load();
    onInvalidDimensions();
  };
  const onResize = () => {
    if (failed) return;
    try {
      validateMediaDimensions(
        video.videoWidth,
        video.videoHeight,
        "The configured background video",
      );
    } catch { fail(); }
  };
  video.addEventListener("resize", onResize);
  video.addEventListener("error", fail);
  return {
    element: video,
    backend: "video",
    destroy() {
      video.removeEventListener("resize", onResize);
      video.removeEventListener("error", fail);
      video.pause();
      video.removeAttribute("src");
      video.removeAttribute("poster");
      video.load();
    },
    resize() {},
    setMotionAllowed(allowed) {
      if (failed) return;
      if (!allowed) {
        video.pause();
        return;
      }
      void video.play().catch(() => undefined);
    },
  };
}

const WEBGL_VERTEX_SHADER = `#version 300 es
precision highp float;
const vec2 p[3] = vec2[3](vec2(-1.0,-1.0),vec2(3.0,-1.0),vec2(-1.0,3.0));
out vec2 uv;
void main(){gl_Position=vec4(p[gl_VertexID],0.0,1.0);uv=p[gl_VertexID]*0.5+0.5;}`;

const WEBGL_FRAGMENT_SHADER = `#version 300 es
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

export const WEBGPU_AURORA_SHADER = `
struct Uniforms {
  resolution: vec2<f32>,
  time: f32,
  seed: f32,
};
@group(0) @binding(0) var<uniform> uniforms: Uniforms;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  var output: VertexOutput;
  output.position = vec4<f32>(positions[index], 0.0, 1.0);
  output.uv = positions[index] * 0.5 + vec2<f32>(0.5);
  return output;
}

@fragment fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let aspect = uniforms.resolution.x / max(uniforms.resolution.y, 1.0);
  let q = (input.uv - vec2<f32>(0.5)) * vec2<f32>(aspect, 1.0);
  let a = sin(q.x * 2.4 + uniforms.time * 0.18 + uniforms.seed) * 0.5 + 0.5;
  let b = sin(q.y * 3.1 - q.x * 1.2 - uniforms.time * 0.13 + uniforms.seed * 1.7) * 0.5 + 0.5;
  let glow = exp(-2.8 * abs(q.y - 0.22 * sin(q.x * 2.0 + uniforms.time * 0.11 + uniforms.seed)));
  let base = vec3<f32>(0.025, 0.035, 0.075);
  let cyan = vec3<f32>(0.08, 0.55, 0.62);
  let violet = vec3<f32>(0.42, 0.16, 0.65);
  return vec4<f32>(base + glow * mix(cyan, violet, a) * mix(0.45, 1.0, b), 1.0);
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
    vertex = compileShader(gl, gl.VERTEX_SHADER, WEBGL_VERTEX_SHADER);
    fragment = compileShader(gl, gl.FRAGMENT_SHADER, WEBGL_FRAGMENT_SHADER);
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
  let destroyed = false;
  const lost = () => {
    if (!destroyed) onLost();
  };
  canvas.addEventListener("webglcontextlost", lost);
  decorateElement(canvas, "webgl2");
  return {
    element: canvas,
    backend: "webgl2",
    draw(timeSeconds) {
      if (destroyed || gl.isContextLost()) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(program);
      gl.uniform2f(resolution, canvas.width, canvas.height);
      gl.uniform1f(time, timeSeconds);
      gl.uniform1f(seedLocation, seed / 0xffff_ffff);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      canvas.removeEventListener("webglcontextlost", lost);
      gl.deleteProgram(program);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
    resize() {},
    setMotionAllowed() {},
  };
}

function gpuCanvasContext(canvas: HTMLCanvasElement): StructuralGpuCanvasContext | undefined {
  const value = (
    canvas.getContext as unknown as (contextId: string) => unknown
  ).call(canvas, "webgpu");
  if (
    typeof value !== "object" ||
    value === null ||
    !("configure" in value) ||
    !("getCurrentTexture" in value)
  ) {
    return undefined;
  }
  return value as StructuralGpuCanvasContext;
}

async function webGpuAurora(
  canvas: HTMLCanvasElement,
  seed: number,
  platform: BackgroundPlatform,
  signal: AbortSignal,
  onLost: () => void,
): Promise<AnimatedCanvasDriver | undefined> {
  const gpu = platform.gpu;
  if (gpu === undefined) return undefined;
  const context = gpuCanvasContext(canvas);
  if (context === undefined) return undefined;

  let device: StructuralGpuDevice | undefined;
  let buffer: StructuralGpuBuffer | undefined;
  let destroyed = false;
  try {
    const adapter = await raceAbort(
      gpu.requestAdapter({ powerPreference: "low-power" }),
      signal,
    );
    if (adapter === null) return undefined;
    const devicePromise = adapter.requestDevice({
      requiredFeatures: [],
      requiredLimits: {},
    });
    try {
      device = await raceAbort(devicePromise, signal);
    } catch (error) {
      void devicePromise.then((lateDevice) => lateDevice.destroy()).catch(() => undefined);
      throw error;
    }
    if (signal.aborted) throw abortError();

    const module = device.createShaderModule({ code: WEBGPU_AURORA_SHADER });
    if (module.getCompilationInfo !== undefined) {
      const information = await raceAbort(module.getCompilationInfo(), signal);
      if (information.messages.some((message) => message.type === "error")) {
        throw new Error("Unable to compile the built-in WebGPU aurora shader.");
      }
    }
    const format = gpu.getPreferredCanvasFormat();
    const pipeline = await raceAbort(
      device.createRenderPipelineAsync({
        layout: "auto",
        vertex: { module, entryPoint: "vertexMain" },
        fragment: {
          module,
          entryPoint: "fragmentMain",
          targets: [{ format }],
        },
        primitive: { topology: "triangle-list" },
      }),
      signal,
    );
    buffer = device.createBuffer({
      size: 16,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer } }],
    });
    const activeDevice = device;
    const activeBuffer = buffer;
    let lossReported = false;
    const reportLoss = () => {
      if (destroyed || lossReported) return;
      lossReported = true;
      onLost();
    };
    const drawFrame = (timeSeconds: number) => {
      activeDevice.queue.writeBuffer(
        activeBuffer,
        0,
        new Float32Array([
          canvas.width,
          canvas.height,
          timeSeconds,
          seed / 0xffff_ffff,
        ]),
      );
      const encoder = activeDevice.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: context.getCurrentTexture().createView(),
            clearValue: { r: 0.025, g: 0.035, b: 0.075, a: 1 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();
      activeDevice.queue.submit([encoder.finish()]);
    };
    context.configure({ alphaMode: "opaque", device: activeDevice, format });
    // Surface one frame while preparation is still transactional. A device
    // that cannot acquire its swapchain falls through before it becomes live.
    drawFrame(0);
    void activeDevice.lost.then(reportLoss, reportLoss);
    decorateElement(canvas, "webgpu");
    return {
      element: canvas,
      backend: "webgpu",
      draw(timeSeconds) {
        if (destroyed) return;
        try {
          drawFrame(timeSeconds);
        } catch {
          reportLoss();
        }
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        context.unconfigure?.();
        activeBuffer.destroy();
        activeDevice.destroy();
      },
      resize() {
        if (destroyed) return;
        try {
          context.configure({ alphaMode: "opaque", device: activeDevice, format });
        } catch {
          reportLoss();
        }
      },
      setMotionAllowed() {},
    };
  } catch (error) {
    context.unconfigure?.();
    buffer?.destroy();
    device?.destroy();
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return undefined;
  }
}

function canvasAurora(
  canvas: HTMLCanvasElement,
  seed: number,
  onLost: () => void,
): AnimatedCanvasDriver | undefined {
  const context = canvas.getContext("2d", { alpha: false });
  if (context === null) return undefined;
  decorateElement(canvas, "canvas2d");
  const phase = (seed / 0xffff_ffff) * Math.PI * 2;
  let destroyed = false;
  let lossReported = false;
  const reportLoss = (event?: Event) => {
    event?.preventDefault();
    if (destroyed || lossReported) return;
    lossReported = true;
    onLost();
  };
  canvas.addEventListener("contextlost", reportLoss);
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
    destroy() {
      if (destroyed) return;
      destroyed = true;
      canvas.removeEventListener("contextlost", reportLoss);
    },
    resize() {},
    setMotionAllowed() {},
  };
}

function animatedDriver(
  driver: AnimatedCanvasDriver,
  background: ProceduralBackground,
  host: HTMLElement,
  platform: BackgroundPlatform,
  onLost: () => void,
): PreparedBackground {
  let frame: number | undefined;
  let timer: number | undefined;
  let allowed = false;
  let lastFrameTimestamp: number | undefined;
  let elapsedMilliseconds = 0;
  let lastDrawMilliseconds = 0;
  let frozenTime = 0;
  let initialized = false;
  let failed = false;
  const fps = clamp(background.fps, 1, MAX_BACKGROUND_FPS);
  const interval = 1_000 / fps;

  const clearSchedule = () => {
    if (frame !== undefined) platform.cancelFrame(frame);
    if (timer !== undefined) clearPlatformTimer(platform, timer);
    frame = undefined;
    timer = undefined;
  };
  const fail = () => {
    if (failed) return;
    failed = true;
    allowed = false;
    clearSchedule();
    onLost();
  };
  const draw = (timeSeconds: number): boolean => {
    try {
      driver.draw(timeSeconds);
      return true;
    } catch {
      fail();
      return false;
    }
  };
  const request = () => {
    timer = undefined;
    if (frame === undefined && allowed) frame = platform.requestFrame(onFrame);
  };
  const schedule = () => {
    if (!allowed || frame !== undefined || timer !== undefined) return;
    const remaining = Math.max(0, interval - (elapsedMilliseconds - lastDrawMilliseconds));
    if (remaining > LOW_FPS_TIMER_THRESHOLD_MILLISECONDS) {
      timer = setPlatformTimer(
        platform,
        request,
        Math.max(0, remaining - FRAME_BUDGET_MILLISECONDS),
      );
    } else {
      request();
    }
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
      draw(frozenTime);
      lastDrawMilliseconds = elapsedMilliseconds;
    }
    schedule();
  };
  const resize = () => {
    if (failed) return;
    try {
      const size = boundedCanvasSize(
        host.clientWidth,
        host.clientHeight,
        platform.devicePixelRatio(),
        clamp(background.renderScale, 0.25, MAX_BACKGROUND_RENDER_SCALE),
      );
      const canvas = driver.element as HTMLCanvasElement;
      const changed = canvas.width !== size.width || canvas.height !== size.height;
      if (canvas.width !== size.width) canvas.width = size.width;
      if (canvas.height !== size.height) canvas.height = size.height;
      if (changed) driver.resize();
      // Resizing a canvas clears its backing store. Repaint the deterministic
      // frozen frame even when reduced-motion or page suspension is active.
      if (!initialized || allowed || changed) {
        if (!draw(frozenTime)) return;
        initialized = true;
      }
    } catch {
      fail();
    }
  };
  resize();
  return {
    element: driver.element,
    backend: driver.backend,
    destroy() {
      clearSchedule();
      allowed = false;
      failed = true;
      driver.destroy();
    },
    resize,
    setMotionAllowed(next) {
      if (failed || allowed === next) return;
      allowed = next;
      if (!allowed) {
        clearSchedule();
        lastFrameTimestamp = undefined;
        return;
      }
      request();
    },
  };
}

function backendOrder(background: ProceduralBackground): readonly ProceduralBackend[] {
  const requested = "backend" in background ? background.backend : "auto";
  if (requested === "canvas2d") return ["canvas2d"];
  if (requested === "webgl2") return ["webgl2", "canvas2d"];
  return ["webgpu", "webgl2", "canvas2d"];
}

export class BackgroundEngine {
  private readonly platform: BackgroundPlatform;
  private readonly resizeObserver: BackgroundResizeObserver;
  private active: PreparedBackground | undefined;
  private pending: AbortController | undefined;
  private lossFallback: AbortController | undefined;
  private generation = 0;
  private destroyed = false;
  private pageActive = true;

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
    this.platform.pageLifecycleTarget?.addEventListener("pagehide", this.onPageHide);
    this.platform.pageLifecycleTarget?.addEventListener("pageshow", this.onPageShow);
    this.resizeObserver = this.platform.createResizeObserver(() => {
      this.active?.resize();
    });
    this.resizeObserver.observe(sourceHost);
  }

  public async replace(
    background: ResolvedBackground,
    fallbackColor = "#070914",
  ): Promise<boolean> {
    if (this.destroyed) return false;
    const generation = ++this.generation;
    this.pending?.abort();
    const controller = new AbortController();
    this.pending = controller;
    let timedOut = false;
    const timeout = setPlatformTimer(this.platform, () => {
      timedOut = true;
      controller.abort();
    }, BACKGROUND_PREPARATION_TIMEOUT_MS);
    try {
      let candidate = await this.prepare(
        background,
        fallbackColor,
        controller.signal,
      );
      while (candidate.activate !== undefined && !candidate.activate()) {
        const prepareFallback = candidate.prepareFallback;
        candidate.destroy();
        if (prepareFallback === undefined) return false;
        candidate = await prepareFallback();
      }
      if (this.destroyed || controller.signal.aborted || generation !== this.generation) {
        candidate.destroy();
        return false;
      }
      this.lossFallback?.abort();
      this.lossFallback = undefined;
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
      if (timedOut) {
        throw new Error("Background preparation timed out.", { cause: error });
      }
      if (
        controller.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError")
      ) {
        return false;
      }
      throw error;
    } finally {
      clearPlatformTimer(this.platform, timeout);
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
    this.lossFallback?.abort();
    this.lossFallback = undefined;
    this.resizeObserver.disconnect();
    this.platform.visibilityTarget.removeEventListener(
      "visibilitychange",
      this.onMotionEnvironmentChange,
    );
    this.platform.motionPreference.removeEventListener(
      "change",
      this.onMotionEnvironmentChange,
    );
    this.platform.pageLifecycleTarget?.removeEventListener("pagehide", this.onPageHide);
    this.platform.pageLifecycleTarget?.removeEventListener("pageshow", this.onPageShow);
    this.active?.destroy();
    this.active = undefined;
    this.sourceHost.replaceChildren();
  }

  private motionAllowed(): boolean {
    return (
      this.pageActive &&
      this.platform.isVisible() &&
      !this.platform.motionPreference.matches
    );
  }

  private readonly onMotionEnvironmentChange = (): void => {
    this.active?.setMotionAllowed(this.motionAllowed());
  };

  private readonly onPageHide = (event: Event): void => {
    this.pageActive = false;
    this.active?.setMotionAllowed(false);
    if (!(event as PageTransitionEvent).persisted) this.destroy();
  };

  private readonly onPageShow = (): void => {
    if (this.destroyed) return;
    this.pageActive = true;
    this.active?.setMotionAllowed(this.motionAllowed());
  };

  private async prepare(
    background: ResolvedBackground,
    fallbackColor: string,
    signal: AbortSignal,
  ): Promise<PreparedBackground> {
    switch (background.kind) {
      case "solid":
        return solidDriver(background.color, this.platform);
      case "image":
        return imageDriver(background, this.platform, signal);
      case "video":
        return this.prepareVideo(background, fallbackColor, signal);
      case "procedural":
        return this.prepareProcedural(
          background,
          fallbackColor,
          signal,
          backendOrder(background),
        );
    }
  }

  private async prepareVideo(
    background: Extract<ResolvedBackground, { kind: "video" }>,
    fallbackColor: string,
    signal: AbortSignal,
  ): Promise<PreparedBackground> {
    let prepared: PreparedBackground | undefined;
    let invalidBeforeActivation = false;
    let activated = false;
    const onInvalidDimensions = () => {
      const failed = prepared;
      if (failed === undefined || !activated) {
        invalidBeforeActivation = true;
        return;
      }
      this.fallbackToSolid(failed, fallbackColor);
    };
    const video = await videoDriver(
      background,
      this.platform,
      signal,
      onInvalidDimensions,
    );
    prepared = {
      element: video.element,
      backend: video.backend,
      activate: () => {
        activated = true;
        return !invalidBeforeActivation;
      },
      prepareFallback: async () => solidDriver(fallbackColor, this.platform),
      destroy: () => video.destroy(),
      resize: () => video.resize(),
      setMotionAllowed: (allowed) => video.setMotionAllowed(allowed),
    };
    return prepared;
  }

  private async prepareProcedural(
    background: ProceduralBackground,
    fallbackColor: string,
    signal: AbortSignal,
    order: readonly ProceduralBackend[],
  ): Promise<PreparedBackground> {
    for (let index = 0; index < order.length; index += 1) {
      if (signal.aborted) throw abortError();
      const backend = order[index];
      if (backend === undefined) continue;
      let prepared: PreparedBackground | undefined;
      let lostBeforeActivation = false;
      let activated = false;
      const onLost = () => {
        const activeCandidate = prepared;
        if (activeCandidate === undefined || !activated) {
          lostBeforeActivation = true;
          return;
        }
        if (this.active !== activeCandidate) return;
        void this.fallbackFromBackendLoss(
          background,
          fallbackColor,
          activeCandidate,
          order.slice(index + 1),
        );
      };
      let driver: AnimatedCanvasDriver | undefined;
      try {
        const canvas = this.platform.createCanvas();
        if (backend === "webgpu") {
          driver = await webGpuAurora(
            canvas,
            background.seed,
            this.platform,
            signal,
            onLost,
          );
        } else if (backend === "webgl2") {
          driver = webGlAurora(canvas, background.seed, onLost);
        } else {
          driver = canvasAurora(canvas, background.seed, onLost);
        }
      } catch (error) {
        if (
          signal.aborted ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          throw error;
        }
        driver = undefined;
      }
      if (driver === undefined) continue;
      try {
        const animated = animatedDriver(
          driver,
          background,
          this.sourceHost,
          this.platform,
          onLost,
        );
        const remainingOrder = order.slice(index + 1);
        prepared = {
          element: animated.element,
          backend: animated.backend,
          activate: () => {
            activated = true;
            return !lostBeforeActivation;
          },
          prepareFallback: () =>
            this.prepareProcedural(
              background,
              fallbackColor,
              signal,
              remainingOrder,
            ),
          destroy: () => animated.destroy(),
          resize: () => animated.resize(),
          setMotionAllowed: (allowed) => animated.setMotionAllowed(allowed),
        };
      } catch {
        driver.destroy();
        continue;
      }
      if (lostBeforeActivation) {
        prepared.destroy();
        continue;
      }
      return prepared;
    }
    return solidDriver(fallbackColor, this.platform);
  }

  private async fallbackFromBackendLoss(
    background: ProceduralBackground,
    fallbackColor: string,
    failed: PreparedBackground,
    order: readonly ProceduralBackend[],
  ): Promise<void> {
    if (
      this.destroyed ||
      this.active !== failed ||
      this.lossFallback !== undefined
    ) {
      return;
    }
    const controller = new AbortController();
    this.lossFallback = controller;
    try {
      let fallback = await this.prepareProcedural(
        background,
        fallbackColor,
        controller.signal,
        order,
      );
      // A prepared GPU/GL candidate can be lost at any point before its
      // no-await handoff into `active`. Apply the same activation handshake as
      // a configured replacement so loss chaining never stalls on a dead
      // fallback backend.
      while (fallback.activate !== undefined && !fallback.activate()) {
        const prepareFallback = fallback.prepareFallback;
        fallback.destroy();
        if (prepareFallback === undefined) return;
        fallback = await prepareFallback();
      }
      if (
        this.destroyed ||
        controller.signal.aborted ||
        this.active !== failed
      ) {
        fallback.destroy();
        return;
      }
      this.sourceHost.replaceChildren(fallback.element);
      this.sourceHost.dataset.backgroundBackend = fallback.backend;
      this.active = fallback;
      fallback.resize();
      fallback.setMotionAllowed(this.motionAllowed());
      failed.destroy();
    } catch (error) {
      if (
        !controller.signal.aborted &&
        !(error instanceof DOMException && error.name === "AbortError")
      ) {
        // Runtime loss must never remove the last drawable layer. A later
        // configuration update can still replace the failed backend.
        console.error("Background fallback failed", error);
      }
    } finally {
      if (this.lossFallback === controller) this.lossFallback = undefined;
    }
  }

  private fallbackToSolid(failed: PreparedBackground, color: string): void {
    if (this.destroyed || this.active !== failed) return;
    const fallback = solidDriver(color, this.platform);
    this.sourceHost.replaceChildren(fallback.element);
    this.sourceHost.dataset.backgroundBackend = fallback.backend;
    this.active = fallback;
    fallback.resize();
    fallback.setMotionAllowed(this.motionAllowed());
    failed.destroy();
  }
}
