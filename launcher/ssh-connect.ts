import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  REMOTE_LAUNCH_PROTOCOL_VERSION,
  REMOTE_LAUNCH_TICKET_FRAGMENT_KEY,
  REMOTE_LAUNCH_TICKET_PATTERN,
  type RemoteLaunchMaterial,
} from "../shared/remote-access.js";
import { writeRemoteBootstrap } from "./remote-bootstrap.js";

const execFileAsync = promisify(execFile);
const MAX_REMOTE_LAUNCH_LINE_BYTES = 4 * 1024;
const TUNNEL_READY_TIMEOUT_MS = 5_000;
const TUNNEL_READY_POLL_MS = 25;
const MASTER_STOP_TIMEOUT_MS = 2_000;
const OPENER_TIMEOUT_MS = 5_000;
const OPENER_MAX_BUFFER_BYTES = 16 * 1024;

export interface SshProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: Error;
}

export interface SshMasterHandle {
  readonly launchLine: Promise<string>;
  readonly exited: Promise<SshProcessExit>;
  stop(): Promise<void>;
}

export interface SshConnectDependencies {
  createControlDirectory(): Promise<{ directory: string; socket: string }>;
  startMaster(
    destination: string,
    controlSocket: string,
    signal?: AbortSignal,
  ): SshMasterHandle;
  localPortAvailable(port: number): Promise<boolean>;
  requestForward(
    destination: string,
    controlSocket: string,
    port: number,
    signal?: AbortSignal,
  ): Promise<void>;
  probeLocalPort(port: number): Promise<boolean>;
  writeBootstrap(directory: string, targetUrl: string): Promise<string>;
  open(url: string, signal?: AbortSignal): Promise<void>;
  stopControlMaster(
    destination: string,
    controlSocket: string,
  ): Promise<void>;
  removeControlDirectory(directory: string): Promise<void>;
  delay(milliseconds: number): Promise<void>;
  now(): number;
}

export interface RemoteBrowserConnection {
  readonly url: string;
  readonly port: number;
  wait(): Promise<SshProcessExit>;
  close(): Promise<void>;
}

export async function createPrivateControlDirectory(
  temporaryDirectory = tmpdir(),
): Promise<{ directory: string; socket: string }> {
  const directory = await mkdtemp(
    join(temporaryDirectory, "browser-tty-connect-"),
  );
  try {
    await chmod(directory, 0o700);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return { directory, socket: join(directory, "control") };
}

function exactKeys(value: object, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return (
    actual.length === sortedExpected.length &&
    actual.every((key, index) => key === sortedExpected[index])
  );
}

export function parseRemoteLaunchLine(line: string): RemoteLaunchMaterial {
  if (
    Buffer.byteLength(line, "utf8") > MAX_REMOTE_LAUNCH_LINE_BYTES ||
    line.length === 0 ||
    line.includes("\n") ||
    line.includes("\r")
  ) {
    throw new Error("The remote launch helper returned an invalid response.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new Error("The remote launch helper did not return valid JSON.");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !exactKeys(parsed, ["version", "host", "port", "ticket", "expiresAt"])
  ) {
    throw new Error("The remote launch helper returned an invalid response.");
  }

  const material = parsed as Partial<RemoteLaunchMaterial>;
  if (
    material.version !== REMOTE_LAUNCH_PROTOCOL_VERSION ||
    material.host !== "127.0.0.1" ||
    !Number.isInteger(material.port) ||
    (material.port ?? 0) < 1 ||
    (material.port ?? 0) > 65_535 ||
    typeof material.ticket !== "string" ||
    !REMOTE_LAUNCH_TICKET_PATTERN.test(material.ticket) ||
    !Number.isSafeInteger(material.expiresAt) ||
    (material.expiresAt ?? 0) < 1
  ) {
    throw new Error("The remote launch helper returned an invalid response.");
  }
  return material as RemoteLaunchMaterial;
}

function validDestination(destination: string): boolean {
  return (
    destination.length > 0 &&
    destination.length <= 1_024 &&
    !destination.startsWith("-") &&
    !/[\u0000-\u0020\u007f]/.test(destination)
  );
}

function validRemoteCommand(command: string): boolean {
  return (
    command.length > 0 &&
    command.length <= 4_096 &&
    /^(?:\/?[A-Za-z0-9_.+-]+)(?:\/[A-Za-z0-9_.+-]+)*$/.test(command)
  );
}

export function discoverySshArguments(
  destination: string,
  controlSocket: string,
  remoteCommand: string,
): string[] {
  if (!validDestination(destination)) {
    throw new Error("Specify one valid SSH destination, such as user@host.");
  }
  if (!validRemoteCommand(remoteCommand)) {
    throw new Error("BROWSER_TTY_REMOTE_LAUNCH_COMMAND is invalid.");
  }
  return [
    "-x",
    "-T",
    "-M",
    "-S",
    controlSocket,
    "-o",
    "ControlMaster=yes",
    "-o",
    "ControlPersist=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "Tunnel=no",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "ForkAfterAuthentication=no",
    "-o",
    "StdinNull=no",
    "-o",
    "SessionType=default",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "RemoteCommand=none",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "--",
    destination,
    remoteCommand,
    "--json",
    "--hold",
  ];
}

export function forwardSshArguments(
  destination: string,
  controlSocket: string,
  port: number,
): string[] {
  if (!validDestination(destination)) {
    throw new Error("Specify one valid SSH destination, such as user@host.");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("The remote launch helper returned an invalid port.");
  }
  const forwarding = `127.0.0.1:${port}:127.0.0.1:${port}`;
  return [
    "-F",
    "/dev/null",
    "-S",
    controlSocket,
    "-O",
    "forward",
    "-o",
    "ExitOnForwardFailure=yes",
    "-L",
    forwarding,
    "--",
    destination,
  ];
}

export function stopSshArguments(
  destination: string,
  controlSocket: string,
): string[] {
  if (!validDestination(destination)) {
    throw new Error("Specify one valid SSH destination, such as user@host.");
  }
  return [
    "-F",
    "/dev/null",
    "-S",
    controlSocket,
    "-O",
    "exit",
    "--",
    destination,
  ];
}

export function remoteBrowserUrl(material: RemoteLaunchMaterial): string {
  return `http://127.0.0.1:${material.port}/#${REMOTE_LAUNCH_TICKET_FRAGMENT_KEY}=${encodeURIComponent(material.ticket)}`;
}

function abortError(): Error {
  const error = new Error("The SSH connection was cancelled.");
  error.name = "AbortError";
  return error;
}

export async function openRemoteBrowser(
  opener: string,
  url: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await execFileAsync(
      opener,
      [url],
      {
        ...(signal === undefined ? {} : { signal }),
        timeout: OPENER_TIMEOUT_MS,
        maxBuffer: OPENER_MAX_BUFFER_BYTES,
      },
    );
  } catch {
    if (signal?.aborted) throw abortError();
    // execFile errors include the full argv and captured stderr. A custom
    // opener can echo or inspect the private bootstrap, so neither is safe to
    // propagate to logs even though its argv contains no ticket.
    throw new Error("Unable to open the browser for the SSH tunnel.");
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

async function waitForTunnel(
  dependencies: SshConnectDependencies,
  master: SshMasterHandle,
  port: number,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = dependencies.now() + TUNNEL_READY_TIMEOUT_MS;
  while (dependencies.now() < deadline) {
    throwIfAborted(signal);
    const result = await Promise.race([
      dependencies.probeLocalPort(port).then((ready) => ({ ready })),
      master.exited.then((exit) => ({ exit })),
    ]);
    if ("exit" in result) {
      throw new Error(describeUnexpectedExit(result.exit, "SSH tunnel"));
    }
    if (result.ready) return;
    await dependencies.delay(TUNNEL_READY_POLL_MS);
  }
  throw new Error("The SSH tunnel did not become ready in time.");
}

function describeUnexpectedExit(exit: SshProcessExit, subject: string): string {
  if (exit.error !== undefined) return `${subject} failed: ${exit.error.message}`;
  if (exit.signal !== null) return `${subject} was terminated by ${exit.signal}.`;
  if (exit.code !== null) return `${subject} exited with status ${exit.code}.`;
  return `${subject} exited unexpectedly.`;
}

export async function establishRemoteBrowserConnection(
  dependencies: SshConnectDependencies,
  destination: string,
  signal?: AbortSignal,
): Promise<RemoteBrowserConnection> {
  if (!validDestination(destination)) {
    throw new Error("Specify one valid SSH destination, such as user@host.");
  }
  throwIfAborted(signal);
  const control = await dependencies.createControlDirectory();
  let master: SshMasterHandle | undefined;
  let handedOff = false;

  try {
    master = dependencies.startMaster(destination, control.socket, signal);
    const material = parseRemoteLaunchLine(await master.launchLine);
    throwIfAborted(signal);
    if (!(await dependencies.localPortAvailable(material.port))) {
      throw new Error(
        `Local loopback port ${material.port} is already in use; cannot preserve the remote gateway origin.`,
      );
    }
    await dependencies.requestForward(
      destination,
      control.socket,
      material.port,
      signal,
    );
    await waitForTunnel(dependencies, master, material.port, signal);
    const targetUrl = remoteBrowserUrl(material);
    const bootstrapUrl = await dependencies.writeBootstrap(
      control.directory,
      targetUrl,
    );
    await dependencies.open(bootstrapUrl, signal);
    throwIfAborted(signal);

    let cleanupPromise: Promise<void> | undefined;
    let closePromise: Promise<void> | undefined;
    const cleanupDirectory = (): Promise<void> => {
      cleanupPromise ??= dependencies.removeControlDirectory(control.directory);
      return cleanupPromise;
    };
    const connection: RemoteBrowserConnection = {
      url: bootstrapUrl,
      port: material.port,
      async wait() {
        const exit = await master!.exited;
        await cleanupDirectory();
        return exit;
      },
      close() {
        closePromise ??= (async () => {
          try {
            await dependencies.stopControlMaster(destination, control.socket);
          } catch {
            // The foreground master may already have noticed a dead SSH transport.
          }
          await master!.stop();
          await cleanupDirectory();
        })();
        return closePromise;
      },
    };
    handedOff = true;
    return connection;
  } finally {
    if (!handedOff) {
      if (master !== undefined) {
        try {
          await dependencies.stopControlMaster(destination, control.socket);
        } catch {
          // A setup failure can happen before the control socket is available.
        }
        await master.stop();
      }
      await dependencies.removeControlDirectory(control.directory);
    }
  }
}

export function createMasterHandle(child: ChildProcess): SshMasterHandle {
  let launchLineSettled = false;
  let resolveLaunchLine!: (line: string) => void;
  let rejectLaunchLine!: (error: Error) => void;
  const launchLine = new Promise<string>((resolveLine, rejectLine) => {
    resolveLaunchLine = resolveLine;
    rejectLaunchLine = rejectLine;
  });
  const chunks: Buffer[] = [];
  let length = 0;
  let protocolError: Error | undefined;

  const stdout = child.stdout;
  if (stdout === null) {
    launchLineSettled = true;
    rejectLaunchLine(new Error("Unable to read the remote launch response."));
  } else {
    const onData = (chunk: Buffer) => {
      if (launchLineSettled) {
        if (chunk.length > 0 && protocolError === undefined) {
          protocolError = new Error(
            "The remote launch helper wrote unexpected trailing output.",
          );
          child.kill("SIGTERM");
        }
        return;
      }
      const newline = chunk.indexOf(0x0a);
      const portion = newline === -1 ? chunk : chunk.subarray(0, newline);
      length += portion.length;
      if (length > MAX_REMOTE_LAUNCH_LINE_BYTES) {
        launchLineSettled = true;
        rejectLaunchLine(
          new Error("The remote launch helper response was too large."),
        );
        child.kill("SIGTERM");
        return;
      }
      chunks.push(portion);
      if (newline === -1) return;
      if (newline !== chunk.length - 1) {
        launchLineSettled = true;
        protocolError = new Error(
          "The remote launch helper wrote unexpected trailing output.",
        );
        rejectLaunchLine(protocolError);
        child.kill("SIGTERM");
        return;
      }
      launchLineSettled = true;
      resolveLaunchLine(Buffer.concat(chunks, length).toString("utf8"));
    };
    stdout.on("data", onData);
    stdout.resume();
  }

  let resolveExit!: (exit: SshProcessExit) => void;
  const exited = new Promise<SshProcessExit>((resolveProcessExit) => {
    resolveExit = resolveProcessExit;
  });
  let spawnError: Error | undefined;
  let stopped = false;
  child.once("error", (error) => {
    spawnError = error;
    if (!launchLineSettled) {
      launchLineSettled = true;
      rejectLaunchLine(error);
    }
  });
  child.once("close", (code, signal) => {
    const processError = spawnError ?? protocolError;
    if (!launchLineSettled) {
      launchLineSettled = true;
      const exit: SshProcessExit =
        processError === undefined
          ? { code, signal }
          : { code, signal, error: processError };
      rejectLaunchLine(
        new Error(describeUnexpectedExit(exit, "SSH remote helper")),
      );
    }
    resolveExit(
      processError === undefined
        ? { code, signal }
        : { code, signal, error: processError },
    );
  });

  return {
    launchLine,
    exited,
    async stop() {
      if (stopped) {
        await exited;
        return;
      }
      stopped = true;
      child.stdin?.end();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      let timeout: NodeJS.Timeout | undefined;
      const stoppedGracefully = await Promise.race([
        exited.then(() => true),
        new Promise<false>((resolveTimeout) => {
          timeout = setTimeout(
            () => resolveTimeout(false),
            MASTER_STOP_TIMEOUT_MS,
          );
          timeout.unref();
        }),
      ]);
      if (timeout !== undefined) clearTimeout(timeout);
      if (!stoppedGracefully && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await exited;
    },
  };
}

async function localPortAvailable(port: number): Promise<boolean> {
  return new Promise<boolean>((resolveAvailable, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") {
        resolveAvailable(false);
      } else {
        reject(error);
      }
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close((error) => {
        if (error) reject(error);
        else resolveAvailable(true);
      });
    });
  });
}

async function probeLocalPort(port: number): Promise<boolean> {
  return new Promise<boolean>((resolveReady) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const settle = (ready: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveReady(ready);
    };
    socket.setTimeout(250, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

function defaultDependencies(): SshConnectDependencies {
  const ssh = process.env.BROWSER_TTY_SSH_COMMAND ?? "ssh";
  const opener = process.env.BROWSER_TTY_OPEN_COMMAND ?? "xdg-open";
  const remoteCommand =
    process.env.BROWSER_TTY_REMOTE_LAUNCH_COMMAND ?? "browser-tty-remote-launch";

  return {
    async createControlDirectory() {
      return createPrivateControlDirectory();
    },
    startMaster(destination, controlSocket, signal) {
      const child = spawn(
        ssh,
        discoverySshArguments(destination, controlSocket, remoteCommand),
        {
          stdio: ["pipe", "pipe", "inherit"],
        },
      );
      const handle = createMasterHandle(child);
      if (signal !== undefined) {
        const abort = () => {
          void handle.stop();
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
        void handle.exited.finally(() => signal.removeEventListener("abort", abort));
      }
      return handle;
    },
    localPortAvailable,
    async requestForward(destination, controlSocket, port, signal) {
      try {
        await execFileAsync(
          ssh,
          forwardSshArguments(destination, controlSocket, port),
          { signal, timeout: 10_000, maxBuffer: 8 * 1024 },
        );
      } catch (error) {
        if (signal?.aborted) throw abortError();
        const stderr = (error as { stderr?: string }).stderr?.trim();
        throw new Error(
          stderr
            ? `Unable to establish the SSH loopback forward: ${stderr}`
            : "Unable to establish the SSH loopback forward.",
        );
      }
    },
    probeLocalPort,
    writeBootstrap: writeRemoteBootstrap,
    async open(url, signal) {
      await openRemoteBrowser(opener, url, signal);
    },
    async stopControlMaster(destination, controlSocket) {
      await execFileAsync(ssh, stopSshArguments(destination, controlSocket), {
        timeout: 2_000,
        maxBuffer: 8 * 1024,
      });
    },
    async removeControlDirectory(directory) {
      await rm(directory, { recursive: true, force: true });
    },
    delay: (milliseconds) =>
      new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds)),
    now: Date.now,
  };
}

function usage(): string {
  return [
    "Usage: browser-tty-connect <ssh-destination>",
    "",
    "Connect to a remote user's loopback-only browser-tty service through OpenSSH.",
    "Configure identities, ports, and jump hosts in ~/.ssh/config.",
  ].join("\n");
}

async function run(): Promise<void> {
  const arguments_ = process.argv.slice(2);
  if (arguments_.length === 1 && (arguments_[0] === "-h" || arguments_[0] === "--help")) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (arguments_.length !== 1 || arguments_[0] === undefined) {
    throw new Error(`${usage()}\n\nSpecify exactly one SSH destination.`);
  }

  const destination = arguments_[0];
  const abortController = new AbortController();
  let receivedSignal: NodeJS.Signals | undefined;
  let connection: RemoteBrowserConnection | undefined;
  const interrupt = (signal: NodeJS.Signals) => {
    receivedSignal ??= signal;
    process.exitCode =
      signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;
    abortController.abort();
    void connection?.close();
  };
  const onSigint = () => interrupt("SIGINT");
  const onSigterm = () => interrupt("SIGTERM");
  const onSighup = () => interrupt("SIGHUP");
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  process.once("SIGHUP", onSighup);

  try {
    connection = await establishRemoteBrowserConnection(
      defaultDependencies(),
      destination,
      abortController.signal,
    );
    process.stdout.write(
      `browser-tty SSH tunnel active on 127.0.0.1:${connection.port}; press Ctrl+C to disconnect.\n`,
    );
    const exit = await connection.wait();
    if (receivedSignal === undefined) {
      throw new Error(describeUnexpectedExit(exit, "SSH tunnel"));
    }
  } catch (error) {
    if (receivedSignal !== undefined) throw abortError();
    throw error;
  } finally {
    await connection?.close();
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
  }

  if (receivedSignal === "SIGINT") process.exitCode = 130;
  else if (receivedSignal === "SIGTERM") process.exitCode = 143;
  else if (receivedSignal === "SIGHUP") process.exitCode = 129;
}

if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  void run().catch((error: unknown) => {
    if ((error as Error).name === "AbortError") return;
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`browser-tty-connect: ${message}\n`);
    process.exitCode = 1;
  });
}
