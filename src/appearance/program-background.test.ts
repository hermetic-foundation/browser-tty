import { describe, expect, it } from "vitest";
import { PROGRAM_BACKGROUND_DOCUMENT } from "./program-background.js";

describe("programmable background sandbox", () => {
  it("locks the opaque frame to its fixed bootstrap and Blob module", () => {
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      '<meta http-equiv="x-dns-prefetch-control" content="off">',
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'",
    );
    for (const directive of [
      "connect-src 'none'",
      "worker-src 'none'",
      "frame-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ]) {
      expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(directive);
    }
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain("new Blob([init.code]");
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain("await import(moduleUrl)");
    expect(PROGRAM_BACKGROUND_DOCUMENT).not.toContain("allow-same-origin");
    expect(PROGRAM_BACKGROUND_DOCUMENT).not.toContain("eval(");
    expect(PROGRAM_BACKGROUND_DOCUMENT).not.toContain("new Function(");
  });

  it("best-effort removes common outbound APIs before importing the user module", () => {
    const importOffset = PROGRAM_BACKGROUND_DOCUMENT.indexOf(
      "await import(moduleUrl)",
    );
    expect(importOffset).toBeGreaterThan(0);
    for (const name of [
      "RTCPeerConnection",
      "webkitRTCPeerConnection",
      "WebSocket",
      "EventSource",
      "XMLHttpRequest",
      "WebTransport",
      "Worker",
      "SharedWorker",
      "fetch",
    ]) {
      const blockedOffset = PROGRAM_BACKGROUND_DOCUMENT.indexOf(`"${name}"`);
      expect(blockedOffset).toBeGreaterThan(0);
      expect(blockedOffset).toBeLessThan(importOffset);
    }
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      "Object.defineProperty(globalThis, name, {",
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toMatch(
      /value:\s*undefined,\s*writable:\s*false,/u,
    );
  });

  it("documents one context contract for every configured backend", () => {
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      'canvas.getContext("2d", { alpha: true })',
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toMatch(
      /canvas\.getContext\("webgl2",\s*\{\s*alpha:\s*true,\s*premultipliedAlpha:\s*true,\s*preserveDrawingBuffer:\s*false,/u,
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain('canvas.getContext("webgpu")');
    expect(PROGRAM_BACKGROUND_DOCUMENT).toMatch(
      /module\.default\(Object\.freeze\(\{\s*canvas,\s*context,\s*backend:\s*init\.backend,\s*theme,/u,
    );
  });

  it("waits for an initial resize and frame and supports every lifecycle hook", () => {
    for (const hook of ["resize", "frame", "motion", "dispose"]) {
      expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(`"${hook}"`);
    }
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      'invoke("motion", Object.freeze({',
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toMatch(
      /await invoke\("dispose", undefined\);[\s\S]*port\?\.postMessage\(\{ type: "disposed" \}\);/u,
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toMatch(
      /await invoke\("motion", Object\.freeze\(\{\s*allowed: init\.motionAllowed === true,[\s\S]*await invoke\("resize",[\s\S]*await renderFrame\(0\);\s*send\(\{ type: "ready" \}\);/u,
    );
  });

  it("keeps only the latest queued resize, frame, and motion state", () => {
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      'queueLifecycle("resize", message.size)',
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      'queueLifecycle("frame", message.time)',
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      'queueLifecycle("motion", message.allowed === true)',
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toMatch(
      /if \(kind === "resize"\) queuedResize = entry;[\s\S]*else if \(kind === "frame"\) queuedFrame = entry;[\s\S]*else queuedMotion = entry;/u,
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      "queuedFrame.sequence < entry.sequence",
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).not.toContain(
      "enqueue(() => applySize(message.size))",
    );
  });

  it("serializes disposal after active work and acknowledges only after cleanup", () => {
    expect(PROGRAM_BACKGROUND_DOCUMENT).toMatch(
      /queuedMotion = undefined;[\s\S]*await work\.catch\(\(\) => undefined\);[\s\S]*await invoke\("dispose", undefined\);[\s\S]*port\?\.postMessage\(\{ type: "disposed" \}\);/u,
    );
  });

  it("survives hostile error values and ignores invalid pre-init messages", () => {
    expect(PROGRAM_BACKGROUND_DOCUMENT).toMatch(
      /const errorText = \(value\) => \{\s*try \{[\s\S]*catch \{\s*return "Programmable background failed\.";/u,
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      'removeEventListener("message", initialize)',
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).toContain(
      'addEventListener("message", initialize)',
    );
    expect(PROGRAM_BACKGROUND_DOCUMENT).not.toContain(
      'addEventListener("message", initialize, { once: true })',
    );
  });
});
