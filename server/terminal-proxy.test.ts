import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalProxy } from "./terminal-proxy.js";
import { ensurePrivateSessionDirectory } from "./session-worker-config.js";

let root: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

describe("worker authentication transport", () => {
  it.each([
    { label: "header", legacy: false, rejectHeader: false, expectedAuthorization: `Bearer ${"A".repeat(43)}`, queryCapability: null, requests: 1 },
    { label: "legacy", legacy: true, rejectHeader: false, expectedAuthorization: undefined, queryCapability: "A".repeat(43), requests: 1 },
    { label: "header fallback", legacy: false, rejectHeader: true, expectedAuthorization: undefined, queryCapability: "A".repeat(43), requests: 2 },
  ])("uses $label worker authentication", async ({
    legacy,
    rejectHeader,
    expectedAuthorization,
    queryCapability,
    requests,
  }) => {
    root = await mkdtemp(join(tmpdir(), "browser-tty-proxy-auth-"));
    const ipcDirectory = join(root, "ipc");
    vi.stubEnv("BROWSER_TTY_IPC_DIR", ipcDirectory);
    await ensurePrivateSessionDirectory(ipcDirectory);
    const sessionId = "a".repeat(32);
    const capability = "A".repeat(43);
    const socketPath = join(ipcDirectory, `${sessionId}.sock`);

    const workerServer = createServer();
    const workerSockets = new WebSocketServer({ noServer: true });
    let workerRequest: IncomingMessage | undefined;
    const workerRequests: IncomingMessage[] = [];
    const workerConnected = new Promise<void>((resolve) => {
      workerServer.on("upgrade", (request, socket, head) => {
        workerRequests.push(request);
        if (rejectHeader && request.headers.authorization !== undefined) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          return;
        }
        workerRequest = request;
        workerSockets.handleUpgrade(request, socket, head, (worker) => {
          workerSockets.emit("connection", worker, request);
          resolve();
        });
      });
    });
    await new Promise<void>((resolve) => workerServer.listen(socketPath, resolve));

    const browserServer = createServer();
    const browserSockets = new WebSocketServer({ server: browserServer });
    await new Promise<void>((resolve) => browserServer.listen(0, "127.0.0.1", resolve));
    const browserPort = (browserServer.address() as AddressInfo).port;
    const acceptedBrowser = new Promise<WebSocket>((resolve) =>
      browserSockets.once("connection", resolve),
    );
    const browserClient = new WebSocket(`ws://127.0.0.1:${browserPort}`);
    const browser = await acceptedBrowser;

    const proxy = await TerminalProxy.create(
      browser,
      new URLSearchParams({
        protocol: "2",
        sessionId,
        outputSequence: "0",
        inputSequence: "0",
      }),
      root,
      { command: "/bin/sh", args: [], cwd: root, env: {} },
      { cols: 80, rows: 24 },
      () => undefined,
      capability,
      legacy,
    );

    try {
      await workerConnected;
      expect(workerRequests).toHaveLength(requests);
      expect(workerRequest?.headers.authorization).toBe(expectedAuthorization);
      const workerUrl = new URL(workerRequest?.url ?? "", "http://worker");
      expect(workerUrl.searchParams.get("capability")).toBe(queryCapability);
    } finally {
      proxy.closeForGatewayReplacement();
      browserClient.close();
      await Promise.race([once(browserClient, "close"), new Promise((resolve) => setTimeout(resolve, 500))]);
      for (const socket of workerSockets.clients) socket.terminate();
      await new Promise<void>((resolve) => workerSockets.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        workerServer.close((error) => error === undefined ? resolve() : reject(error)),
      );
      await new Promise<void>((resolve) => browserSockets.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        browserServer.close((error) => error === undefined ? resolve() : reject(error)),
      );
    }
  });
});
