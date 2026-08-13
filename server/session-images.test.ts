import { mkdtemp, readFile, stat, access, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionImageStore } from "./session-images.js";

const requestId = "8a2074cf-4dd8-4d46-8f84-c9e90f7e6bea";
const roots: string[] = [];

function pngBytes(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
}

async function fixture(): Promise<{ root: string; store: SessionImageStore }> {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-image-test-"));
  roots.push(root);
  return {
    root,
    store: new SessionImageStore({ BROWSER_TTY_RUNTIME_DIR: root }),
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("session clipboard image storage", () => {
  it("atomically preserves exact bytes in a private session path", async () => {
    const { store } = await fixture();
    const image = pngBytes();
    await store.start(requestId, "image/png", image.byteLength);
    expect(await store.append(requestId, 0, image.toString("base64"))).toBe(
      image.byteLength,
    );

    const path = await store.finish(requestId);
    expect(path).toMatch(/browser-tty-images-[^/]+\/clipboard-[a-f0-9]{32}\.png$/);
    expect(await readFile(path)).toEqual(image);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(path, ".."))).mode & 0o777).toBe(0o700);

    await store.close();
    await expect(access(path)).rejects.toThrow();
  });

  it("rejects cross-request chunks and removes partial files on cancel", async () => {
    const { root, store } = await fixture();
    const image = pngBytes();
    await store.start(requestId, "image/png", image.byteLength);
    await expect(
      store.append("1aef2408-f4a6-40dd-8b32-4898b32ac1ab", 0, image.toString("base64")),
    ).rejects.toMatchObject({ code: "unknown-upload" });
    await store.cancel(requestId);
    await expect(store.finish(requestId)).rejects.toMatchObject({
      code: "unknown-upload",
    });
    await store.close();
    expect(await access(root).then(() => true)).toBe(true);
  });

  it("rejects malformed content and out-of-order chunks", async () => {
    const { store } = await fixture();
    const invalid = Buffer.from("not a png");
    await store.start(requestId, "image/png", invalid.byteLength);
    await store.append(requestId, 0, invalid.toString("base64"));
    await expect(store.finish(requestId)).rejects.toMatchObject({
      code: "invalid-image",
    });

    const image = pngBytes();
    await store.start(requestId, "image/png", image.byteLength);
    await expect(
      store.append(requestId, 1, image.toString("base64")),
    ).rejects.toMatchObject({ code: "invalid-offset" });
    await store.close();
  });
});
