import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { SessionWorker } from "./session-worker.js";
import { createSessionWorkerConfig } from "./session-worker-config.js";

const pty = vi.hoisted(() => ({
  pid: 2147483647,
  onData: vi.fn(() => ({ dispose() {} })),
  onExit: vi.fn(() => ({ dispose() {} })),
  kill: vi.fn(), write: vi.fn(), resize: vi.fn(), pause: vi.fn(), resume: vi.fn(),
}));
vi.mock("node-pty", () => ({ spawn: () => pty }));

let root: string;
let worker: SessionWorker;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  const stopped = worker?.terminate();
  await vi.advanceTimersByTimeAsync(1000);
  await stopped;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  if (root) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  root = await mkdtemp(join(tmpdir(), "btty-life-"));
  vi.stubEnv("BROWSER_TTY_IPC_DIR", join(root, "ipc"));
  const { config } = await createSessionWorkerConfig(join(root, "runtime"), {
    command: "/bin/sh", args: [], cwd: root, env: {},
  }, { cols: 80, rows: 24 });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  worker = new SessionWorker(config);
  await worker.start();
  async function attach(capability = config.capability) {
    const socket = new WebSocket(
      `ws+unix://${config.socketPath}:/attach?version=2&outputAck=0&inputSequence=0`,
      { headers: { Authorization: `Bearer ${capability}` } },
    );
    sockets.push(socket);
    await once(socket, "message");
    return socket;
  }
  async function detach(socket: WebSocket) {
    socket.close();
    await once(socket, "close");
  }
  return { config, attach, detach };
}

it("expires a disconnected session after 30 seconds and removes its resources", async () => {
  const { config, attach, detach } = await fixture();
  await detach(await attach());
  await vi.advanceTimersByTimeAsync(29_999);
  expect(pty.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(pty.kill).toHaveBeenCalledWith("SIGHUP");
  await vi.advanceTimersByTimeAsync(750);
  await worker.wait();
  expect(pty.kill).toHaveBeenCalledWith("SIGKILL");
  await expect(stat(config.directory)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(config.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("cancels expiration on replacement attachment and starts a fresh window on disconnect", async () => {
  const { attach, detach } = await fixture();
  await detach(await attach());
  await vi.advanceTimersByTimeAsync(29_000);
  const replacement = await attach();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(pty.kill).not.toHaveBeenCalled();
  await detach(replacement);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(pty.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(pty.kill).toHaveBeenCalledWith("SIGHUP");
});

it("does not abandon a replacement when the superseded gateway closes", async () => {
  const { attach } = await fixture();
  const original = await attach();
  const closed = once(original, "close");
  await attach();
  await closed;
  await vi.advanceTimersByTimeAsync(31_000);
  expect(pty.kill).not.toHaveBeenCalled();
});

it("does not extend the deadline for an invalid resume sequence", async () => {
  const { config, attach, detach } = await fixture();
  await detach(await attach());
  await vi.advanceTimersByTimeAsync(29_000);
  const rejected = new WebSocket(
    `ws+unix://${config.socketPath}:/attach?version=2&outputAck=1&inputSequence=0`,
    { headers: { Authorization: `Bearer ${config.capability}` } },
  );
  sockets.push(rejected);
  const [code] = await once(rejected, "close");
  expect(code).toBe(1008);
  await vi.advanceTimersByTimeAsync(1000);
  expect(pty.kill).toHaveBeenCalledWith("SIGHUP");
});

it("accepts a legacy gateway query credential during a rollback", async () => {
  const { config, detach } = await fixture();
  const legacy = new WebSocket(
    `ws+unix://${config.socketPath}:/attach?version=2&outputAck=0&inputSequence=0&capability=${config.capability}`,
  );
  sockets.push(legacy);
  await once(legacy, "message");
  await vi.advanceTimersByTimeAsync(31_000);
  expect(pty.kill).not.toHaveBeenCalled();
  await detach(legacy);
});
