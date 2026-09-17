import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REMOTE_LAUNCH_QUERY_KEY } from "../shared/remote-access.js";
import type { AccessConfig } from "./access-config.js";
import type { PtyLaunchConfig } from "./pty-config.js";
import { RemoteLaunchTicketStore } from "./remote-launch-tickets.js";

const mocks = vi.hoisted(() => ({
  launch: {
    command: "/bin/example-shell",
    args: ["--login"],
    cwd: "/configured/remote/cwd",
    env: { TERM: "xterm-256color" },
  } satisfies PtyLaunchConfig,
  create: vi.fn(async (..._arguments: unknown[]) => ({
    closeForGatewayReplacement: vi.fn(),
  })),
}));

vi.mock("./pty-config.js", () => ({
  readPtyLaunchConfig: vi.fn(() => mocks.launch),
}));
vi.mock("./terminal-proxy.js", () => ({
  TerminalProxy: { create: mocks.create },
}));

import { attachTerminalEndpoint } from "./terminal-endpoint.js";

beforeEach(() => mocks.create.mockClear());

describe("remote terminal launch", () => {
  it("authorizes a normal terminal without overriding configured PTY cwd", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const access: AccessConfig = {
      allowedOrigins: [origin],
      loopback: true,
      token: "g".repeat(43),
    };
    const tickets = new RemoteLaunchTicketStore();
    const issued = tickets.issue(origin);
    const launch = tickets.redeem(issued.ticket, origin)!;
    const endpoint = attachTerminalEndpoint(
      server,
      access,
      "/tmp/browser-tty-remote-test",
      undefined,
      tickets,
    );
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/terminal?cols=80&rows=24&protocol=2&${REMOTE_LAUNCH_QUERY_KEY}=${launch.launchToken}`,
      ["browser-tty"],
      { origin },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
      expect(mocks.create.mock.calls[0]?.[3]).toBe(mocks.launch);
      expect(mocks.create.mock.calls[0]?.[3]).toMatchObject({
        cwd: "/configured/remote/cwd",
      });
    } finally {
      socket.close();
      await endpoint.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error)),
      );
    }
  });
});

describe("session resume compatibility", () => {
  it("hands an already-loaded query-credential page to its legacy worker", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const endpoint = attachTerminalEndpoint(server, {
      allowedOrigins: [origin], loopback: true, token: "g".repeat(43),
    }, "/tmp/browser-tty-legacy-resume-test");
    const capability = "A".repeat(43);
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/terminal?cols=80&rows=24&protocol=2&sessionId=${"a".repeat(32)}&sessionCapability=${capability}`,
      ["browser-tty"],
      { origin },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
      expect(mocks.create.mock.calls[0]?.[6]).toBe(capability);
      expect(mocks.create.mock.calls[0]?.[7]).toBe(true);
    } finally {
      socket.close();
      await endpoint.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error)),
      );
    }
  });

  it("rejects ambiguous header and legacy query credentials", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const endpoint = attachTerminalEndpoint(server, {
      allowedOrigins: [origin], loopback: true, token: "g".repeat(43),
    }, "/tmp/browser-tty-ambiguous-resume-test");
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/terminal?cols=80&rows=24&protocol=2&sessionId=${"a".repeat(32)}&sessionCapability=${"A".repeat(43)}`,
      ["browser-tty", `browser-tty.resume.${"B".repeat(43)}`],
      { origin },
    );

    try {
      const [response] = await new Promise<[import("node:http").IncomingMessage]>((resolve, reject) => {
        socket.once("unexpected-response", (_request, result) => resolve([result]));
        socket.once("error", reject);
      });
      expect(response.statusCode).toBe(403);
      response.resume();
      expect(mocks.create).not.toHaveBeenCalled();
    } finally {
      socket.terminate();
      await endpoint.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error)),
      );
    }
  });
});
