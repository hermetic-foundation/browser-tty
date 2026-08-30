import { describe, expect, it, vi } from "vitest";
import type { EndpointState } from "../server/runtime-state.js";
import type { LoopbackRequestOptions } from "./loopback-request.js";
import {
  mintRemoteLaunchTicket,
  parseRemoteLaunchArguments,
  prepareRemoteLaunch,
  remoteOrigin,
  type RemoteLaunchDependencies,
} from "./remote-launch.js";

const endpoint: EndpointState = {
  version: 1,
  host: "127.0.0.1",
  port: 49152,
  pid: process.pid,
  nonce: "0123456789abcdef0123456789abcdef",
  token: "g".repeat(43),
};
const ticket = Buffer.alloc(32, 9).toString("base64url");

describe("remote launch helper", () => {
  it("mints through private credentials but returns only public tunnel material", async () => {
    const request = vi.fn(async (_options: LoopbackRequestOptions) => {
      return {
        statusCode: 201,
        body: JSON.stringify({ ticket, expiresAt: 31_000 }),
      };
    });
    await expect(mintRemoteLaunchTicket(endpoint, request)).resolves.toEqual({
      ticket,
      expiresAt: 31_000,
    });
    expect(request).toHaveBeenCalledOnce();
    const options = request.mock.calls[0]![0];
    expect(options).toMatchObject({
      host: "127.0.0.1",
      port: endpoint.port,
      path: "/auth/remote-launch-ticket",
      method: "POST",
    });
    expect(options.headers).toEqual({
      Authorization: `Bearer ${endpoint.token}`,
      "Content-Type": "application/json",
      "Content-Length": expect.any(String),
      Origin: remoteOrigin(endpoint),
      "X-Browser-TTY-Nonce": endpoint.nonce,
    });
    expect(JSON.parse(String(options.body))).toEqual({
      origin: remoteOrigin(endpoint),
    });
  });

  it("waits for healthy owner state and omits its bearer and nonce", async () => {
    let now = 0;
    const dependencies: RemoteLaunchDependencies = {
      startService: vi.fn(async () => undefined),
      readEndpoint: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValue(endpoint),
      processExists: () => true,
      probe: vi.fn(async () => true),
      mint: vi.fn(async () => ({ ticket, expiresAt: 31_000 })),
      delay: vi.fn(async () => { now += 50; }),
      now: () => now,
    };
    const material = await prepareRemoteLaunch(dependencies);
    expect(material).toEqual({
      version: 1,
      host: "127.0.0.1",
      port: endpoint.port,
      ticket,
      expiresAt: 31_000,
    });
    expect(JSON.stringify(material)).not.toContain(endpoint.token);
    expect(JSON.stringify(material)).not.toContain(endpoint.nonce);
  });

  it("accepts only the machine protocol and optional hold flag", () => {
    expect(parseRemoteLaunchArguments(["--json"])).toEqual({ hold: false });
    expect(parseRemoteLaunchArguments(["--json", "--hold"])).toEqual({ hold: true });
    expect(() => parseRemoteLaunchArguments([])).toThrow("Usage");
    expect(() => parseRemoteLaunchArguments(["--json", "--json"])).toThrow("Usage");
    expect(() => parseRemoteLaunchArguments(["--json", "--verbose"])).toThrow("Usage");
  });
});
