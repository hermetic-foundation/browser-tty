import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import WebSocket from "ws";
import { expect, it, vi } from "vitest";
import { SessionWorker } from "./session-worker.js";
import { createSessionWorkerConfig } from "./session-worker-config.js";

it.skipIf(process.platform !== "linux")("expires a real PTY and its HUP-resistant child after disconnect", async () => {
  const root = await mkdtemp(join(tmpdir(), "btty-real-"));
  vi.stubEnv("BROWSER_TTY_IPC_DIR", join(root, "ipc"));
  let worker: SessionWorker | undefined;
  let socket: WebSocket | undefined;
  const childFile = join(root, "child");
  const childScript = `process.on('SIGHUP', () => {}); require('fs').writeFileSync(${JSON.stringify(childFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const script = `process.on('SIGHUP', () => {}); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], {stdio:'ignore'}); setInterval(() => {}, 1000);`;
  async function running(pid: number) {
    try {
      const value = await readFile(`/proc/${pid}/stat`, "utf8");
      return value.slice(value.lastIndexOf(") ") + 2).split(" ")[0] !== "Z";
    } catch { return false; }
  }
  try {
    const { config } = await createSessionWorkerConfig(join(root, "runtime"), {
      command: process.execPath, args: ["-e", script], cwd: root,
      env: { PATH: process.env.PATH ?? "/bin" },
    }, { cols: 80, rows: 24 });
    worker = new SessionWorker(config);
    await worker.start();
    socket = new WebSocket(`ws+unix://${config.socketPath}:/attach?version=2&outputAck=0&inputSequence=0`, {
      headers: { Authorization: `Bearer ${config.capability}` },
    });
    const [message] = await once(socket, "message");
    const ready = JSON.parse(message.toString()) as { pid: number };
    await expect.poll(async () => readFile(childFile, "utf8").catch(() => "")).not.toBe("");
    const child = Number(await readFile(childFile, "utf8"));
    socket.terminate();
    await once(socket, "close");
    const disconnectedAt = Date.now();
    expect(await running(ready.pid)).toBe(true);
    expect(await running(child)).toBe(true);
    await worker.wait();
    expect(Date.now() - disconnectedAt).toBeGreaterThanOrEqual(29_500);
    await expect.poll(() => running(ready.pid)).toBe(false);
    await expect.poll(() => running(child)).toBe(false);
    await expect(stat(config.directory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(config.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    socket?.terminate();
    await worker?.terminate();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
