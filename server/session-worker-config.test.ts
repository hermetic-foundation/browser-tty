import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSessionWorkerConfig,
  readSessionWorkerConfig,
} from "./session-worker-config.js";

const roots: string[] = [];
afterEach(async () => {
  delete process.env.BROWSER_TTY_IPC_DIR;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-worker-config-"));
  roots.push(root);
  process.env.BROWSER_TTY_IPC_DIR = join(root, "short-ipc");
  return createSessionWorkerConfig(
    join(root, "runtime"),
    { command: "/bin/sh", args: ["-l"], cwd: "/tmp", env: { TERM: "xterm-256color" } },
    { cols: 80, rows: 24 },
  );
}

describe("session worker configuration", () => {
  it("publishes private one-shot capabilities outside the socket metadata", async () => {
    const created = await fixture();
    expect((await stat(created.config.directory)).mode & 0o777).toBe(0o700);
    expect((await stat(created.path)).mode & 0o777).toBe(0o600);
    expect(created.config.socketPath).toMatch(/\.sock$/);
    const parsed = await readSessionWorkerConfig(created.path);
    expect(parsed).toEqual(created.config);
    await expect(stat(created.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects tampering without consuming a worker capability", async () => {
    const created = await fixture();
    const value = JSON.parse(await readFile(created.path, "utf8")) as Record<string, unknown>;
    value.socketPath = join(created.config.directory, "../../foreign.sock");
    await writeFile(created.path, JSON.stringify(value), { mode: 0o600 });
    await expect(readSessionWorkerConfig(created.path)).rejects.toThrow(/invalid/);
    await expect(stat(created.path)).resolves.toBeDefined();
  });
});
