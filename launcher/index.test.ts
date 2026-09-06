import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { EndpointState } from "../server/runtime-state.js";
import {
  endpointUrl,
  launchBrowserTerminal,
  openDesktopBrowser,
  readPrivateEndpoint,
  type LauncherDependencies,
} from "./index.js";

const endpoint: EndpointState = {
  version: 1,
  host: "127.0.0.1",
  port: 49152,
  pid: process.pid,
  nonce: "0123456789abcdef0123456789abcdef",
  token: "abcdefghijklmnopqrstuvwxyzABCDEFGH012345678",
};

describe("desktop launcher", () => {
  it("constructs a fragment-authenticated loopback URL", () => {
    const url = new URL(endpointUrl(endpoint));
    expect(url.hostname).toMatch(/^browser-tty-[a-f0-9]{32}\.localhost$/);
    expect(url.port).toBe("49152");
    expect(url.hash).toBe(`#token=${endpoint.token}`);
  });

  it("does not expose the gateway bearer when the browser opener fails", async () => {
    const url = endpointUrl(endpoint);
    let failure: unknown;
    try {
      await openDesktopBrowser(process.execPath, url);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "Unable to open the browser terminal.",
    );
    expect((failure as Error).message).not.toContain(endpoint.token);
    expect((failure as Error).message).not.toContain(url);
  });

  it("opens an existing healthy service idempotently", async () => {
    const opened: string[] = [];
    const dependencies: LauncherDependencies = {
      startService: vi.fn(async () => undefined),
      readEndpoint: vi.fn(async () => endpoint),
      processExists: () => true,
      probe: vi.fn(async () => true),
      open: vi.fn(async (url) => {
        opened.push(url);
      }),
      delay: vi.fn(async () => undefined),
      now: () => 0,
    };

    await launchBrowserTerminal(dependencies);
    await launchBrowserTerminal(dependencies);

    expect(dependencies.startService).toHaveBeenCalledTimes(2);
    expect(new Set(opened).size).toBe(2);
    for (const address of opened) expect(new URL(address).hostname).toMatch(/^browser-tty-[a-f0-9]{32}\.localhost$/);
  });

  it("waits through stale and unhealthy discovery state", async () => {
    let now = 0;
    const readEndpoint = vi
      .fn<LauncherDependencies["readEndpoint"]>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(endpoint);
    const probe = vi
      .fn<LauncherDependencies["probe"]>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const open = vi.fn(async () => undefined);
    await launchBrowserTerminal({
      startService: async () => undefined,
      readEndpoint,
      processExists: () => true,
      probe,
      open,
      delay: async () => {
        now += 50;
      },
      now: () => now,
    });
    expect(readEndpoint).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/^http:\/\/browser-tty-[a-f0-9]{32}\.localhost:49152\/#token=/));
  });

  it("rejects endpoint files readable by another user", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-tty-launcher-"));
    const path = join(root, "endpoint.json");
    await writeFile(path, JSON.stringify(endpoint), { mode: 0o600 });
    expect(await readPrivateEndpoint(path)).toEqual(endpoint);
    await chmod(path, 0o644);
    expect(await readPrivateEndpoint(path)).toBeUndefined();
  });
});
