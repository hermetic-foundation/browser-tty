import { spawn } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { RemoteLaunchMaterial } from "../shared/remote-access.js";
import {
  discoverySshArguments,
  createPrivateControlDirectory,
  createMasterHandle,
  establishRemoteBrowserConnection,
  forwardSshArguments,
  openRemoteBrowser,
  parseRemoteLaunchLine,
  remoteBrowserUrl,
  stopSshArguments,
  type SshConnectDependencies,
  type SshMasterHandle,
  type SshProcessExit,
} from "./ssh-connect.js";
import {
  REMOTE_BOOTSTRAP_FILENAME,
  remoteBootstrapHtml,
  writeRemoteBootstrap,
} from "./remote-bootstrap.js";

const ticket = "a".repeat(43);
const material: RemoteLaunchMaterial = {
  version: 1,
  host: "127.0.0.1",
  port: 49_152,
  ticket,
  expiresAt: 2_000_000_000_000,
};
const bootstrapUrl =
  "file:///tmp/browser-tty-connect-test/launch.html";

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function fakeMaster(line = JSON.stringify(material)): {
  handle: SshMasterHandle;
  exit: ReturnType<typeof deferred<SshProcessExit>>;
  stop: ReturnType<typeof vi.fn>;
} {
  const exit = deferred<SshProcessExit>();
  const stop = vi.fn(async () => {
    exit.resolve({ code: 0, signal: null });
  });
  return {
    handle: {
      launchLine: Promise.resolve(line),
      exited: exit.promise,
      stop,
    },
    exit,
    stop,
  };
}

function fakeDependencies(
  master: SshMasterHandle,
  overrides: Partial<SshConnectDependencies> = {},
): SshConnectDependencies {
  return {
    createControlDirectory: vi.fn(async () => ({
      directory: "/tmp/browser-tty-connect-test",
      socket: "/tmp/browser-tty-connect-test/control",
    })),
    startMaster: vi.fn(() => master),
    localPortAvailable: vi.fn(async () => true),
    requestForward: vi.fn(async () => undefined),
    probeLocalPort: vi.fn(async () => true),
    writeBootstrap: vi.fn(async () => bootstrapUrl),
    open: vi.fn(async () => undefined),
    stopControlMaster: vi.fn(async () => undefined),
    removeControlDirectory: vi.fn(async () => undefined),
    delay: vi.fn(async () => undefined),
    now: () => 0,
    ...overrides,
  };
}

describe("SSH remote launch protocol", () => {
  it("creates the SSH control directory with an explicit owner-only mode", async () => {
    const parent = await mkdtemp(join(tmpdir(), "browser-tty-control-parent-"));
    try {
      const control = await createPrivateControlDirectory(parent);
      expect((await stat(control.directory)).mode & 0o777).toBe(0o700);
      expect(control.socket).toBe(join(control.directory, "control"));
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("parses the exact bounded loopback launch description", () => {
    expect(parseRemoteLaunchLine(JSON.stringify(material))).toEqual(material);
  });

  it.each([
    ["non-JSON", "not json"],
    ["log output", `starting service\n${JSON.stringify(material)}`],
    ["non-loopback host", JSON.stringify({ ...material, host: "localhost" })],
    ["unknown field", JSON.stringify({ ...material, token: "secret" })],
    ["invalid ticket", JSON.stringify({ ...material, ticket: "short" })],
    ["invalid port", JSON.stringify({ ...material, port: 0 })],
  ])("rejects %s", (_label, response) => {
    expect(() => parseRemoteLaunchLine(response)).toThrow(/remote launch helper/i);
  });

  it("constructs a ticket-only fragment on the forwarded loopback origin", () => {
    const url = remoteBrowserUrl(material);
    expect(new URL(url).hostname).toMatch(/^browser-tty-[a-f0-9]{32}\.localhost$/);
    expect(new URL(url).hash).toBe(`#remote-launch-ticket=${ticket}`);
    expect(url).not.toContain("token=");
  });

  it("does not expose the ticket when the browser opener fails", async () => {
    const url = bootstrapUrl;
    let failure: unknown;
    try {
      await openRemoteBrowser(process.execPath, url);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "Unable to open the browser for the SSH tunnel.",
    );
    expect((failure as Error).message).not.toContain(ticket);
    expect((failure as Error).message).not.toContain(url);
  });

  it("writes an owner-only fixed-name bootstrap that replaces its location", async () => {
    const directory = await mkdtemp(join(tmpdir(), "browser-tty-bootstrap-"));
    await chmod(directory, 0o700);
    const targetUrl = remoteBrowserUrl(material);
    try {
      const launchUrl = await writeRemoteBootstrap(directory, targetUrl);
      const path = fileURLToPath(launchUrl);
      const status = await stat(path);
      const html = await readFile(path, "utf8");

      expect(basename(path)).toBe(REMOTE_BOOTSTRAP_FILENAME);
      expect(status.mode & 0o777).toBe(0o600);
      expect(launchUrl).not.toContain(ticket);
      expect(html).toBe(remoteBootstrapHtml(targetUrl));
      expect(html).toContain(`location.replace(${JSON.stringify(targetUrl)})`);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    `http://127.0.0.1/#remote-launch-ticket=${ticket}`,
    `http://127.0.0.1:0/#remote-launch-ticket=${ticket}`,
    `http://127.0.0.1:080/#remote-launch-ticket=${ticket}`,
    `http://127.0.0.1:65536/#remote-launch-ticket=${ticket}`,
    `http://localhost:49152/#remote-launch-ticket=${ticket}`,
    `http://127.0.0.1:49152/#remote-launch-ticket=${ticket}&extra=1`,
    `http://127.0.0.1:49152/#remote-launch-ticket=short`,
  ])("rejects a non-canonical bootstrap target %s", (targetUrl) => {
    expect(() => remoteBootstrapHtml(targetUrl)).toThrow(/invalid/i);
  });

  it("terminates a held master that writes anything after its one JSON line", async () => {
    const script = [
      `process.stdout.write(${JSON.stringify(`${JSON.stringify(material)}\n`)})`,
      `setTimeout(() => process.stdout.write("unexpected"), 10)`,
      `setInterval(() => {}, 1000)`,
    ].join(";");
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const master = createMasterHandle(child);

    expect(parseRemoteLaunchLine(await master.launchLine)).toEqual(material);
    const exit = await master.exited;
    expect(exit.error?.message).toMatch(/unexpected trailing output/i);
    await master.stop();
  });
});

describe("OpenSSH command construction", () => {
  it("uses a held control master without agent, X11, or configured forwards", () => {
    const arguments_ = discoverySshArguments(
      "alice@workstation",
      "/tmp/control",
      "browser-tty-remote-launch",
    );
    expect(arguments_).toEqual(
      expect.arrayContaining([
        "-x",
        "-T",
        "-M",
        "ForwardAgent=no",
        "Tunnel=no",
        "PermitLocalCommand=no",
        "ForkAfterAuthentication=no",
        "StdinNull=no",
        "SessionType=default",
        "ClearAllForwardings=yes",
        "browser-tty-remote-launch",
        "--json",
        "--hold",
      ]),
    );
    expect(arguments_).not.toContain("-A");
    expect(arguments_.at(-4)).toBe("alice@workstation");
  });

  it("forwards only the same numeric port on explicit IPv4 loopback", () => {
    const arguments_ = forwardSshArguments(
      "alice@workstation",
      "/tmp/control",
      49_152,
    );
    expect(arguments_).toContain("127.0.0.1:49152:127.0.0.1:49152");
    expect(arguments_).toEqual(
      expect.arrayContaining([
        "-F",
        "/dev/null",
        "-O",
        "forward",
        "ExitOnForwardFailure=yes",
      ]),
    );
  });

  it("terminates only the private control master", () => {
    expect(stopSshArguments("alice@workstation", "/tmp/control")).toEqual([
      "-F",
      "/dev/null",
      "-S",
      "/tmp/control",
      "-O",
      "exit",
      "--",
      "alice@workstation",
    ]);
  });

  it.each(["", "-ProxyCommand=bad", "host name", "host\nname"])(
    "rejects an unsafe destination %j",
    (destination) => {
      expect(() =>
        discoverySshArguments(
          destination,
          "/tmp/control",
          "browser-tty-remote-launch",
        ),
      ).toThrow(/SSH destination/);
    },
  );
});

describe("SSH connection lifecycle", () => {
  it("forwards, verifies readiness, and opens before handing off", async () => {
    const master = fakeMaster();
    const dependencies = fakeDependencies(master.handle);
    const connection = await establishRemoteBrowserConnection(
      dependencies,
      "alice@workstation",
    );

    expect(dependencies.requestForward).toHaveBeenCalledWith(
      "alice@workstation",
      "/tmp/browser-tty-connect-test/control",
      49_152,
      undefined,
    );
    expect(dependencies.writeBootstrap).toHaveBeenCalledWith(
      "/tmp/browser-tty-connect-test",
      expect.stringMatching(/^http:\/\/browser-tty-[a-f0-9]{32}\.localhost:49152\/#remote-launch-ticket=/),
    );
    expect(dependencies.open).toHaveBeenCalledWith(
      bootstrapUrl,
      undefined,
    );
    expect(connection.url).toBe(bootstrapUrl);
    expect(JSON.stringify(vi.mocked(dependencies.open).mock.calls)).not.toContain(
      ticket,
    );
    expect(connection.port).toBe(49_152);

    await connection.close();
    expect(dependencies.stopControlMaster).toHaveBeenCalledTimes(1);
    expect(master.stop).toHaveBeenCalledTimes(1);
    expect(dependencies.removeControlDirectory).toHaveBeenCalledWith(
      "/tmp/browser-tty-connect-test",
    );
  });

  it("fails clearly and tears down the master when the matching port is busy", async () => {
    const master = fakeMaster();
    const dependencies = fakeDependencies(master.handle, {
      localPortAvailable: vi.fn(async () => false),
    });

    await expect(
      establishRemoteBrowserConnection(dependencies, "alice@workstation"),
    ).rejects.toThrow(/port 49152 is already in use/i);
    expect(dependencies.requestForward).not.toHaveBeenCalled();
    expect(dependencies.open).not.toHaveBeenCalled();
    expect(master.stop).toHaveBeenCalledTimes(1);
    expect(dependencies.removeControlDirectory).toHaveBeenCalledTimes(1);
  });

  it("cleans up every setup artifact when forwarding fails", async () => {
    const master = fakeMaster();
    const dependencies = fakeDependencies(master.handle, {
      requestForward: vi.fn(async () => {
        throw new Error("forward refused");
      }),
    });

    await expect(
      establishRemoteBrowserConnection(dependencies, "alice@workstation"),
    ).rejects.toThrow("forward refused");
    expect(dependencies.stopControlMaster).toHaveBeenCalledTimes(1);
    expect(master.stop).toHaveBeenCalledTimes(1);
    expect(dependencies.removeControlDirectory).toHaveBeenCalledTimes(1);
  });

  it("cleans up the forward when opening the browser fails", async () => {
    const master = fakeMaster();
    const dependencies = fakeDependencies(master.handle, {
      open: vi.fn(async () => {
        throw new Error("opener unavailable");
      }),
    });

    await expect(
      establishRemoteBrowserConnection(dependencies, "alice@workstation"),
    ).rejects.toThrow("opener unavailable");
    expect(dependencies.stopControlMaster).toHaveBeenCalledTimes(1);
    expect(master.stop).toHaveBeenCalledTimes(1);
    expect(dependencies.removeControlDirectory).toHaveBeenCalledTimes(1);
  });

  it("does not compare a remote expiry timestamp to the local host clock", async () => {
    const master = fakeMaster(
      JSON.stringify({ ...material, expiresAt: 99 }),
    );
    const dependencies = fakeDependencies(master.handle, { now: () => 99 });

    const connection = await establishRemoteBrowserConnection(
      dependencies,
      "alice@workstation",
    );
    expect(dependencies.localPortAvailable).toHaveBeenCalledWith(49_152);
    expect(dependencies.requestForward).toHaveBeenCalledTimes(1);
    expect(dependencies.open).toHaveBeenCalledWith(
      bootstrapUrl,
      undefined,
    );
    await connection.close();
  });

  it("reports an unexpected master exit and removes its private control path", async () => {
    const master = fakeMaster();
    const dependencies = fakeDependencies(master.handle);
    const connection = await establishRemoteBrowserConnection(
      dependencies,
      "alice@workstation",
    );
    master.exit.resolve({ code: 255, signal: null });

    await expect(connection.wait()).resolves.toEqual({ code: 255, signal: null });
    expect(dependencies.removeControlDirectory).toHaveBeenCalledWith(
      "/tmp/browser-tty-connect-test",
    );
  });

  it("makes signal-equivalent close calls wait for one complete cleanup", async () => {
    const master = fakeMaster();
    const stopGate = deferred<void>();
    const stopControlMaster = vi.fn(() => stopGate.promise);
    const dependencies = fakeDependencies(master.handle, { stopControlMaster });
    const connection = await establishRemoteBrowserConnection(
      dependencies,
      "alice@workstation",
    );

    const first = connection.close();
    const second = connection.close();
    await Promise.resolve();
    expect(stopControlMaster).toHaveBeenCalledTimes(1);
    expect(dependencies.removeControlDirectory).not.toHaveBeenCalled();

    stopGate.resolve(undefined);
    await Promise.all([first, second]);
    expect(master.stop).toHaveBeenCalledTimes(1);
    expect(dependencies.removeControlDirectory).toHaveBeenCalledTimes(1);
  });

  it("retains the bootstrap until tunnel cleanup removes its private directory", async () => {
    const master = fakeMaster();
    const directory = await mkdtemp(join(tmpdir(), "browser-tty-connect-test-"));
    await chmod(directory, 0o700);
    const dependencies = fakeDependencies(master.handle, {
      createControlDirectory: vi.fn(async () => ({
        directory,
        socket: join(directory, "control"),
      })),
      writeBootstrap: writeRemoteBootstrap,
      removeControlDirectory: (path) => rm(path, { recursive: true, force: true }),
    });

    const connection = await establishRemoteBrowserConnection(
      dependencies,
      "alice@workstation",
    );
    const bootstrapPath = fileURLToPath(connection.url);
    expect((await stat(bootstrapPath)).isFile()).toBe(true);
    await connection.close();
    await expect(stat(bootstrapPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans up an in-progress control master on SIGHUP", async () => {
    const parent = await mkdtemp(join(tmpdir(), "browser-tty-sighup-test-"));
    const fakeSsh = join(parent, "fake-ssh");
    await writeFile(
      fakeSsh,
      [
        `#!${process.execPath}`,
        'if (process.argv.includes("-O")) process.exit(0);',
        "process.stdin.resume();",
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const entrypoint = fileURLToPath(new URL("./ssh-connect.ts", import.meta.url));
    const child = spawn(
      process.execPath,
      ["--import", "tsx", entrypoint, "test-host"],
      {
        env: {
          ...process.env,
          TMPDIR: parent,
          BROWSER_TTY_SSH_COMMAND: fakeSsh,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      const deadline = Date.now() + 5_000;
      while (
        !(await readdir(parent)).some((entry) =>
          entry.startsWith("browser-tty-connect-"),
        )
      ) {
        if (Date.now() >= deadline) {
          throw new Error("SSH client did not create its control directory");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      child.kill("SIGHUP");
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit, rejectExit) => {
          const timeout = setTimeout(
            () => rejectExit(new Error("SSH client did not exit after SIGHUP")),
            5_000,
          );
          child.once("error", rejectExit);
          child.once("exit", (code, signal) => {
            clearTimeout(timeout);
            resolveExit({ code, signal });
          });
        },
      );
      expect(exit).toEqual({ code: 129, signal: null });
      expect(
        (await readdir(parent)).filter((entry) =>
          entry.startsWith("browser-tty-connect-"),
        ),
      ).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await rm(parent, { recursive: true, force: true });
    }
  }, 10_000);
});
