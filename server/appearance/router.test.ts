import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_PUBLIC_APPEARANCE_CATALOG_BYTES,
  parsePublicAppearanceCatalog,
  projectLegacyPublicAppearanceCatalog,
  type LegacyPublicAppearanceCatalog,
  type PublicAppearanceCatalog,
  type PublicAppearanceSnapshot,
} from "../../shared/appearance-protocol.js";
import { AppearanceManager } from "./manager.js";
import { attachAppearanceRoutes } from "./router.js";
import { encodeTokenProtocol } from "../websocket-policy.js";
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

async function runtimeServer(
  token?: string,
  loopback = true,
  allowedOrigins: readonly string[] = [],
): Promise<{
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
  attachAppearanceRoutes(app, manager, () => ({
    allowedOrigins,
    loopback,
    token,
  }));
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
  it("requires the gateway capability and issues a scoped HttpOnly media cookie", async () => {
    const token = "appearance route secret token";
    const { baseUrl, manager } = await runtimeServer(token);
    expect((await fetch(`${baseUrl}/api/v1/appearance`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/v1/appearance/catalog`)).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/v2/appearance/catalog`)).status).toBe(403);
    expect((await fetch(
      `${baseUrl}${manager.snapshot.font.faces[0]!.url}`,
    )).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/v1/appearance/auth`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong" },
    })).status).toBe(403);

    const authentication = await fetch(`${baseUrl}/api/v1/appearance/auth`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(authentication.status).toBe(204);
    const setCookie = authentication.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("Path=/api/v1/appearance");
    expect(setCookie).toContain("Path=/api/v2/appearance");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).not.toContain("Secure");
    expect(setCookie).not.toContain(token);
    const cookie = setCookie.split(";", 1)[0] ?? "";
    expect((await fetch(`${baseUrl}/api/v1/appearance/auth`, {
      method: "POST",
      headers: { Cookie: cookie },
    })).status).toBe(204);

    for (const version of ["v1", "v2"]) {
      const catalog = await fetch(
        `${baseUrl}/api/${version}/appearance/catalog`,
        { headers: { Cookie: cookie } },
      );
      expect(catalog.status).toBe(200);
    }
    const asset = await fetch(
      `${baseUrl}${manager.snapshot.font.faces[0]!.url}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("private");
    expect(asset.headers.get("vary")).toContain("Cookie");

    const external = await runtimeServer(
      token,
      true,
      ["https://terminal.example"],
    );
    expect((await fetch(
      `${external.baseUrl}/api/v1/appearance/auth`,
      { method: "POST", headers: { Authorization: `Bearer ${token}` } },
    )).status).toBe(403);
    const externalAuthentication = await fetch(
      `${external.baseUrl}/api/v1/appearance/auth`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: "https://terminal.example",
        },
      },
    );
    expect(externalAuthentication.headers.get("set-cookie")).toContain("Secure");
  });

  it("authenticates arbitrary UTF-8 tokens through a header-safe encoding", async () => {
    const token = "  密码\n appearance secret  ";
    const { baseUrl, manager } = await runtimeServer(token);
    const authorization = `Bearer ${encodeTokenProtocol(token)}`;

    const authentication = await fetch(`${baseUrl}/api/v1/appearance/auth`, {
      method: "POST",
      headers: { Authorization: authorization },
    });
    expect(authentication.status).toBe(204);
    expect(authentication.headers.get("set-cookie")).not.toContain(token);
    expect((await fetch(`${baseUrl}/api/v2/appearance/catalog`, {
      headers: { Authorization: authorization },
    })).status).toBe(200);
    expect((await fetch(
      `${baseUrl}${manager.snapshot.font.faces[0]!.url}`,
      { headers: { Authorization: authorization } },
    )).status).toBe(200);
  });

  it("serves a sanitized conditional snapshot and immutable registered assets", async () => {
    const { baseUrl, fixture, manager } = await runtimeServer();
    const response = await fetch(`${baseUrl}/api/v1/appearance`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("etag")).toBe(`"${manager.snapshot.revision}"`);
    const snapshot = (await response.json()) as PublicAppearanceSnapshot;
    expect(JSON.stringify(snapshot)).not.toContain(fixture.root);

    const legacyCatalogResponse = await fetch(
      `${baseUrl}/api/v1/appearance/catalog`,
    );
    expect(legacyCatalogResponse.status).toBe(200);
    const legacyCatalog =
      (await legacyCatalogResponse.json()) as LegacyPublicAppearanceCatalog;
    expect(legacyCatalog.version).toBe(1);

    const catalogResponse = await fetch(
      `${baseUrl}/api/v2/appearance/catalog`,
    );
    expect(catalogResponse.status).toBe(200);
    expect(catalogResponse.headers.get("cache-control")).toBe("no-store");
    expect(catalogResponse.headers.get("x-content-type-options")).toBe(
      "nosniff",
    );
    expect(catalogResponse.headers.get("cross-origin-resource-policy")).toBe(
      "same-origin",
    );
    expect(catalogResponse.headers.get("etag")).toBe(
      `"${manager.catalog.revision}"`,
    );
    const catalog = (await catalogResponse.json()) as PublicAppearanceCatalog;
    expect(catalog.version).toBe(2);
    expect(catalog.revision).toBe(snapshot.revision);
    expect(catalog.defaultProfile).toBe("default");
    expect(catalog.profiles).toHaveLength(1);
    expect(legacyCatalog.profiles).toEqual(catalog.profiles);
    expect(JSON.stringify(catalog)).not.toContain(fixture.root);

    const conditional = await fetch(`${baseUrl}/api/v1/appearance`, {
      headers: { "If-None-Match": `"${snapshot.revision}"` },
    });
    expect(conditional.status).toBe(304);
    expect(conditional.headers.get("cache-control")).toBe("no-store");
    const conditionalCatalog = await fetch(
      `${baseUrl}/api/v2/appearance/catalog`,
      { headers: { "If-None-Match": `"${catalog.revision}"` } },
    );
    expect(conditionalCatalog.status).toBe(304);
    expect(conditionalCatalog.headers.get("cache-control")).toBe("no-store");
    const conditionalLegacyCatalog = await fetch(
      `${baseUrl}/api/v1/appearance/catalog`,
      { headers: { "If-None-Match": `"${catalog.revision}"` } },
    );
    expect(conditionalLegacyCatalog.status).toBe(304);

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

  it("retains and serves assets referenced only by a non-default catalog profile", async () => {
    const { baseUrl, fixture, manager } = await runtimeServer();
    await writeFile(
      fixture.configPath,
      `version = 2
[appearance]
default_profile = "default"

[appearance.profiles.default]
label = "Default"

[appearance.profiles.motion]
label = "Motion"

[appearance.profiles.motion.background]
preset = "motion"
`,
    );
    expect(await manager.reload()).toBe(true);
    expect(manager.snapshot.background.kind).toBe("solid");
    expect(manager.catalog.revision).toBe(manager.snapshot.revision);
    const motion = manager.catalog.profiles.find(({ id }) => id === "motion");
    expect(motion?.background.kind).toBe("video");
    if (motion?.background.kind !== "video") {
      throw new Error("expected non-default video profile");
    }
    expect(motion.background.url).toContain(`/${manager.catalog.revision}/`);
    expect(motion.background.posterUrl).toContain(
      `/${manager.catalog.revision}/`,
    );

    const response = await fetch(`${baseUrl}${motion.background.url}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/webm");
  });

  it("publishes programs only on v2 and projects them to solids on v1 GET and SSE", async () => {
    const { baseUrl, fixture, manager } = await runtimeServer();
    const code = "export default () => ({ frame() {} });\n";
    await writeFile(
      fixture.configPath,
      `version = 3
[appearance]
default_profile = "code"

[appearance.profiles.code]
label = "Code"

[appearance.profiles.code.background]
shade = 0.4
fps = 24
render_scale = 0.5

[appearance.profiles.code.background.program]
backend = "canvas2d"
code = ${JSON.stringify(code)}
`,
    );
    expect(await manager.reload()).toBe(true);

    const current = (await (
      await fetch(`${baseUrl}/api/v2/appearance/catalog`)
    ).json()) as PublicAppearanceCatalog;
    const legacy = (await (
      await fetch(`${baseUrl}/api/v1/appearance/catalog`)
    ).json()) as LegacyPublicAppearanceCatalog;
    expect(current.version).toBe(2);
    expect(current.profiles[0]?.background).toEqual({
      kind: "program",
      preset: "code",
      backend: "canvas2d",
      code,
      shade: 0.4,
      fps: 24,
      renderScale: 0.5,
    });
    expect(legacy.version).toBe(1);
    expect(legacy.profiles[0]?.background).toEqual({
      kind: "solid",
      preset: "solid",
      shade: 0.4,
      color: current.profiles[0]?.theme.background,
    });
    expect(JSON.stringify(legacy)).not.toContain(code);

    for (const [endpoint, expected] of [
      ["/api/v1/appearance/catalog/events", legacy],
      ["/api/v2/appearance/catalog/events", current],
    ] as const) {
      const abort = new AbortController();
      const response = await fetch(`${baseUrl}${endpoint}`, {
        signal: abort.signal,
      });
      const reader = response.body!.getReader();
      const event = await readSseEvent(reader);
      const data = event.event
        .split("\n")
        .find((line) => line.startsWith("data: "))!;
      expect(JSON.parse(data.slice(6))).toEqual(expected);
      await reader.cancel();
      abort.abort();
    }
  });

  it("delivers a near-limit v2 catalog on a fresh SSE connection", async () => {
    const { manager } = await runtimeServer();
    const template = manager.catalog.profiles[0]!;
    const candidate = {
      ...manager.catalog,
      defaultProfile: "p0",
      profiles: Array.from({ length: 4 }, (_, index) => {
        const id = `p${index}`;
        return {
          ...template,
          id,
          label: `Program ${index}`,
          background: {
            kind: "program",
            preset: id,
            backend: "canvas2d",
            code: "x".repeat(120_000),
            shade: 0.5,
            fps: 30,
            renderScale: 0.75,
          },
        };
      }),
    };
    const catalog = parsePublicAppearanceCatalog(
      candidate,
      "http://127.0.0.1/",
    );
    const bytes = Buffer.byteLength(JSON.stringify(catalog), "utf8");
    expect(bytes).toBeGreaterThan(480_000);
    expect(bytes).toBeLessThanOrEqual(MAX_PUBLIC_APPEARANCE_CATALOG_BYTES);

    const fakeManager = {
      catalog,
      subscribeCatalog: (
        listener: (value: PublicAppearanceCatalog) => void,
        emitCurrent: boolean,
      ) => {
        if (emitCurrent) listener(catalog);
        return () => undefined;
      },
      onClose: () => () => undefined,
    } as unknown as AppearanceManager;
    const app = express();
    attachAppearanceRoutes(app, fakeManager, () => ({
      allowedOrigins: [],
      loopback: true,
      token: undefined,
    }));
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
    const abort = new AbortController();
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/v2/appearance/catalog/events`,
      { signal: abort.signal },
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const event = await readSseEvent(reader);
    const data = event.event
      .split("\n")
      .find((line) => line.startsWith("data: "))!;
    expect(Buffer.byteLength(data.slice(6), "utf8")).toBe(bytes);
    expect(JSON.parse(data.slice(6))).toEqual(catalog);
    await reader.cancel();
    abort.abort();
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

  it.each([
    ["legacy", "/api/v1/appearance/catalog/events", 1],
    ["current", "/api/v2/appearance/catalog/events", 2],
  ] as const)("streams the immediate $0 catalog and later revisions over SSE", async (
    _generation,
    endpoint,
    version,
  ) => {
    const { baseUrl, fixture, manager } = await runtimeServer();
    const abort = new AbortController();
    const response = await fetch(`${baseUrl}${endpoint}`, {
      signal: abort.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    const first = await readSseEvent(reader);
    expect(first.event).toContain("event: appearance-catalog");
    expect(first.event).toContain(`id: ${manager.catalog.revision}`);
    const firstData = first.event
      .split("\n")
      .find((line) => line.startsWith("data: "))!;
    const expected = version === 2
      ? manager.catalog
      : projectLegacyPublicAppearanceCatalog(
          manager.catalog,
          "http://127.0.0.1/",
        );
    expect(JSON.parse(firstData.slice(6))).toEqual(expected);
    expect(JSON.parse(firstData.slice(6))).toHaveProperty("version", version);

    await writeTestConfig(fixture.configPath, {
      background: "motion",
      shade: 0.7,
    });
    expect(await manager.reload()).toBe(true);
    const second = await readSseEvent(reader, first.rest);
    expect(second.event).toContain("event: appearance-catalog");
    expect(second.event).toContain(`id: ${manager.catalog.revision}`);
    expect(second.event).toContain('"shade":0.7');
    await manager.close();
    expect((await reader.read()).done).toBe(true);
    abort.abort();
  });
});
