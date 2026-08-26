import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicAppearanceSnapshot } from "../../shared/appearance-protocol.js";
import { AppearanceManager } from "./manager.js";
import { attachAppearanceRoutes } from "./router.js";
import {
  createAppearanceRuntimeFixture,
  writeTestConfig,
  writeVideoBackground,
  type AppearanceRuntimeFixture,
} from "./runtime-test-helpers.js";

const fixtures: AppearanceRuntimeFixture[] = [];
const servers: Server[] = [];
const managers: AppearanceManager[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    fixtures.splice(0).map(({ root }) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

async function runtimeServer(): Promise<{
  readonly baseUrl: string;
  readonly fixture: AppearanceRuntimeFixture;
  readonly manager: AppearanceManager;
}> {
  const fixture = await createAppearanceRuntimeFixture();
  fixtures.push(fixture);
  await writeVideoBackground(fixture.dataRoot);
  await writeTestConfig(fixture.configPath, { background: "motion" });
  const manager = await AppearanceManager.create(fixture.paths, {
    watch: false,
    onError: () => undefined,
  });
  managers.push(manager);
  const app = express();
  app.disable("x-powered-by");
  attachAppearanceRoutes(app, manager);
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    fixture,
    manager,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function readSseEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  carried = "",
): Promise<{ readonly event: string; readonly rest: string }> {
  const decoder = new TextDecoder();
  let buffer = carried;
  while (!buffer.includes("\n\n")) {
    const result = await reader.read();
    if (result.done) throw new Error("SSE stream ended before an event");
    buffer += decoder.decode(result.value, { stream: true });
  }
  const boundary = buffer.indexOf("\n\n");
  return {
    event: buffer.slice(0, boundary),
    rest: buffer.slice(boundary + 2),
  };
}

describe("appearance HTTP routes", () => {
  it("serves a sanitized conditional snapshot and immutable registered assets", async () => {
    const { baseUrl, fixture, manager } = await runtimeServer();
    const response = await fetch(`${baseUrl}/api/v1/appearance`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("etag")).toBe(`"${manager.snapshot.revision}"`);
    const snapshot = (await response.json()) as PublicAppearanceSnapshot;
    expect(JSON.stringify(snapshot)).not.toContain(fixture.root);

    const conditional = await fetch(`${baseUrl}/api/v1/appearance`, {
      headers: { "If-None-Match": `"${snapshot.revision}"` },
    });
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get("cache-control")).toBe("no-store");

    const fontResponse = await fetch(`${baseUrl}${snapshot.font.faces[0]!.url}`);
    expect(fontResponse.status).toBe(200);
    expect(fontResponse.headers.get("content-type")).toBe("font/woff2");
    expect(fontResponse.headers.get("cache-control")).toContain("immutable");
    expect(fontResponse.headers.get("cross-origin-resource-policy")).toBe(
      "same-origin",
    );
    expect(fontResponse.headers.get("access-control-allow-origin")).toBeNull();
    expect(Buffer.from(await fontResponse.arrayBuffer()).subarray(0, 4).toString())
      .toBe("wOF2");

    const stale = await fetch(
      `${baseUrl}${snapshot.font.faces[0]!.url.replace(snapshot.revision, "0".repeat(64))}`,
    );
    expect(stale.status).toBe(404);
    expect(await stale.text()).not.toContain(fixture.root);
    const invalid = await fetch(
      `${baseUrl}/api/v1/appearance/assets/${snapshot.revision}/..%2Fetc%2Fpasswd`,
    );
    expect(invalid.status).toBe(404);
  });

  it("supports single byte ranges for video without broadening other asset access", async () => {
    const { baseUrl, manager } = await runtimeServer();
    const background = manager.snapshot.background;
    if (background.kind !== "video") throw new Error("expected video fixture");

    const partial = await fetch(`${baseUrl}${background.url}`, {
      headers: { Range: "bytes=1-4" },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("accept-ranges")).toBe("bytes");
    expect(partial.headers.get("content-range")).toMatch(/^bytes 1-4\/\d+$/u);
    expect(await partial.arrayBuffer()).toHaveProperty("byteLength", 4);

    const suffix = await fetch(`${baseUrl}${background.url}`, {
      headers: { Range: "bytes=-3" },
    });
    expect(suffix.status).toBe(206);
    expect(await suffix.arrayBuffer()).toHaveProperty("byteLength", 3);

    const invalid = await fetch(`${baseUrl}${background.url}`, {
      headers: { Range: "bytes=0-1,4-5" },
    });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toMatch(/^bytes \*\/\d+$/u);

    const head = await fetch(`${baseUrl}${background.url}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toMatch(/^\d+$/u);
    expect(await head.text()).toBe("");
  });

  it("keeps serving verified last-good bytes after a corrupt atomic replacement", async () => {
    const { baseUrl, fixture, manager } = await runtimeServer();
    const initialRevision = manager.snapshot.revision;
    const url = manager.snapshot.font.faces[0]!.url;
    const beforeResponse = await fetch(`${baseUrl}${url}`);
    expect(beforeResponse.status).toBe(200);
    const before = Buffer.from(await beforeResponse.arrayBuffer());

    const selectedAsset = join(
      fixture.dataRoot,
      "fonts",
      "jetbrains-mono-nerd",
      "regular.woff2",
    );
    const replacement = `${selectedAsset}.replacement`;
    await writeFile(replacement, Buffer.from("corrupt asset"));
    await rename(replacement, selectedAsset);

    expect(await manager.reload()).toBe(false);
    expect(manager.snapshot.revision).toBe(initialRevision);
    const afterResponse = await fetch(`${baseUrl}${url}`);
    expect(afterResponse.status).toBe(200);
    expect(Buffer.from(await afterResponse.arrayBuffer())).toEqual(before);
  });

  it("keeps a bounded prior snapshot's immutable assets available after publish", async () => {
    const { baseUrl, fixture, manager } = await runtimeServer();
    const previousRevision = manager.snapshot.revision;
    const previousUrl = manager.snapshot.font.faces[0]!.url;
    const expected = await readFile(
      join(
        fixture.dataRoot,
        "fonts",
        "jetbrains-mono-nerd",
        "regular.woff2",
      ),
    );

    await writeTestConfig(fixture.configPath, {
      background: "motion",
      size: 18,
    });
    expect(await manager.reload()).toBe(true);
    expect(manager.snapshot.revision).not.toBe(previousRevision);

    const response = await fetch(`${baseUrl}${previousUrl}`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(expected);

    for (const size of [19, 20, 21, 22]) {
      await writeTestConfig(fixture.configPath, {
        background: "motion",
        size,
      });
      expect(await manager.reload()).toBe(true);
    }
    expect((await fetch(`${baseUrl}${previousUrl}`)).status).toBe(404);
  });

  it("streams an immediate full snapshot and subsequent atomic revisions over SSE", async () => {
    const { baseUrl, fixture, manager } = await runtimeServer();
    const abort = new AbortController();
    const response = await fetch(`${baseUrl}/api/v1/appearance/events`, {
      signal: abort.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const first = await readSseEvent(reader);
    expect(first.event).toContain("event: appearance");
    expect(first.event).toContain(`id: ${manager.snapshot.revision}`);
    const firstData = first.event
      .split("\n")
      .find((line) => line.startsWith("data: "))!;
    expect(JSON.parse(firstData.slice(6))).toEqual(manager.snapshot);

    await writeTestConfig(fixture.configPath, {
      background: "motion",
      shade: 0.7,
    });
    expect(await manager.reload()).toBe(true);
    const second = await readSseEvent(reader, first.rest);
    expect(second.event).toContain(`id: ${manager.snapshot.revision}`);
    expect(second.event).toContain('"shade":0.7');
    await manager.close();
    expect((await reader.read()).done).toBe(true);
    abort.abort();
  });
});
