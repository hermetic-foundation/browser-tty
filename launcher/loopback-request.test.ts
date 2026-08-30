import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestLoopback } from "./loopback-request.js";

const execFileAsync = promisify(execFile);

const originalProxyEnvironment = {
  HTTP_PROXY: process.env.HTTP_PROXY,
  NO_PROXY: process.env.NO_PROXY,
  NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
};

function restoreEnvironment(name: keyof typeof originalProxyEnvironment): void {
  const value = originalProxyEnvironment[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  vi.unstubAllGlobals();
  restoreEnvironment("HTTP_PROXY");
  restoreEnvironment("NO_PROXY");
  restoreEnvironment("NODE_USE_ENV_PROXY");
});

describe("private loopback HTTP transport", () => {
  it("bypasses global fetch and proxy environment while preserving credentials", async () => {
    let authorization: string | undefined;
    let nonce: string | undefined;
    const target = createServer((request, response) => {
      authorization = request.headers.authorization;
      nonce = request.headers["x-browser-tty-nonce"] as string | undefined;
      response.end("ok");
    });
    const proxyRequests: string[] = [];
    const proxy = createServer((request, response) => {
      proxyRequests.push(request.url ?? "");
      response.statusCode = 502;
      response.end("proxy must not receive loopback traffic");
    });
    await Promise.all([
      new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve)),
    ]);

    try {
      const targetPort = (target.address() as AddressInfo).port;
      const proxyPort = (proxy.address() as AddressInfo).port;
      process.env.NODE_USE_ENV_PROXY = "1";
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
      process.env.NO_PROXY = "";
      const globalFetch = vi.fn(() => {
        throw new Error("global fetch must not run");
      });
      vi.stubGlobal("fetch", globalFetch);

      await expect(requestLoopback({
        host: "127.0.0.1",
        port: targetPort,
        path: "/healthz",
        method: "GET",
        headers: {
          Authorization: "Bearer private-gateway-token",
          "X-Browser-TTY-Nonce": "private-startup-nonce",
        },
      })).resolves.toEqual({ statusCode: 200, body: "ok" });
      expect(globalFetch).not.toHaveBeenCalled();
      expect(proxyRequests).toEqual([]);
      expect(authorization).toBe("Bearer private-gateway-token");
      expect(nonce).toBe("private-startup-nonce");
    } finally {
      await Promise.all([
        new Promise<void>((resolve, reject) =>
          target.close((error) => error === undefined ? resolve() : reject(error)),
        ),
        new Promise<void>((resolve, reject) =>
          proxy.close((error) => error === undefined ? resolve() : reject(error)),
        ),
      ]);
    }
  });

  it("bounds request and response bodies", async () => {
    await expect(requestLoopback({
      host: "127.0.0.1",
      port: 1,
      path: "/",
      method: "POST",
      headers: {},
      body: "x".repeat(16 * 1024 + 1),
    })).rejects.toThrow("invalid");

    const server = createServer((_request, response) => {
      response.end("x".repeat(16 * 1024 + 1));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await expect(requestLoopback({
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        path: "/",
        method: "GET",
        headers: {},
      })).rejects.toThrow("too large");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error)),
      );
    }
  });

  it("enforces an absolute deadline against a trickling response", async () => {
    const server = createServer((_request, response) => {
      response.write("a");
      const interval = setInterval(() => response.write("b"), 20);
      response.once("close", () => clearInterval(interval));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const startedAt = Date.now();
    try {
      await expect(requestLoopback({
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        path: "/",
        method: "GET",
        headers: {},
        timeoutMs: 75,
      })).rejects.toThrow("timed out");
      expect(Date.now() - startedAt).toBeLessThan(500);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error)),
      );
    }
  });

  it("keeps private headers out of NODE_DEBUG http and net diagnostics", async () => {
    const authorization = "Bearer debug-private-gateway-token";
    const nonce = "debug-private-startup-nonce";
    const server = createServer((_request, response) => response.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const moduleUrl = new URL("./loopback-request.ts", import.meta.url).href;
      const script = [
        `const { requestLoopback } = await import(${JSON.stringify(moduleUrl)});`,
        "const response = await requestLoopback({",
        'host: "127.0.0.1",',
        `port: ${(server.address() as AddressInfo).port},`,
        'path: "/", method: "GET",',
        `headers: { Authorization: ${JSON.stringify(authorization)}, "X-Browser-TTY-Nonce": ${JSON.stringify(nonce)} },`,
        "});",
        'if (response.body !== "ok") process.exit(2);',
      ].join("\n");
      const { stderr } = await execFileAsync(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", script],
        {
          env: { ...process.env, NODE_DEBUG: "http,net" },
          timeout: 5_000,
          maxBuffer: 128 * 1024,
        },
      );
      expect(stderr).not.toContain(authorization);
      expect(stderr).not.toContain(nonce);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error)),
      );
    }
  });
});
