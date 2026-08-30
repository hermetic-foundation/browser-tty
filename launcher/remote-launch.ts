import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  REMOTE_LAUNCH_PROTOCOL_VERSION,
  REMOTE_LAUNCH_TICKET_MINT_PATH,
  REMOTE_LAUNCH_TICKET_PATTERN,
  type RemoteLaunchMaterial,
} from "../shared/remote-access.js";
import type { EndpointState } from "../server/runtime-state.js";
import {
  probeEndpoint,
  readPrivateEndpoint,
} from "./endpoint-discovery.js";
import {
  requestLoopback,
  type LoopbackRequester,
} from "./loopback-request.js";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 50;

export interface RemoteLaunchDependencies {
  startService(): Promise<void>;
  readEndpoint(): Promise<EndpointState | undefined>;
  processExists(pid: number): boolean;
  probe(endpoint: EndpointState): Promise<boolean>;
  mint(endpoint: EndpointState): Promise<{
    readonly ticket: string;
    readonly expiresAt: number;
  }>;
  delay(milliseconds: number): Promise<void>;
  now(): number;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function remoteOrigin(endpoint: EndpointState): string {
  return `http://${endpoint.host}:${endpoint.port}`;
}

export async function mintRemoteLaunchTicket(
  endpoint: EndpointState,
  request: LoopbackRequester = requestLoopback,
): Promise<{ readonly ticket: string; readonly expiresAt: number }> {
  const origin = remoteOrigin(endpoint);
  const body = JSON.stringify({ origin });
  const response = await request({
    host: endpoint.host,
    port: endpoint.port,
    path: REMOTE_LAUNCH_TICKET_MINT_PATH,
    method: "POST",
    headers: {
      Authorization: `Bearer ${endpoint.token}`,
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
      Origin: origin,
      "X-Browser-TTY-Nonce": endpoint.nonce,
    },
    body,
  });
  if (response.statusCode !== 201) {
    throw new Error(`Gateway rejected remote launch (${response.statusCode}).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body) as unknown;
  } catch {
    throw new Error("Gateway returned invalid remote-launch material.");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Object.keys(parsed).length !== 2
  ) {
    throw new Error("Gateway returned invalid remote-launch material.");
  }
  const material = parsed as Record<string, unknown>;
  if (
    typeof material.ticket !== "string" ||
    !REMOTE_LAUNCH_TICKET_PATTERN.test(material.ticket) ||
    !Number.isSafeInteger(material.expiresAt)
  ) {
    throw new Error("Gateway returned invalid remote-launch material.");
  }
  return {
    ticket: material.ticket,
    expiresAt: material.expiresAt as number,
  };
}

export async function prepareRemoteLaunch(
  dependencies: RemoteLaunchDependencies,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<RemoteLaunchMaterial> {
  await dependencies.startService();
  const deadline = dependencies.now() + timeoutMs;
  let lastMintError: unknown;
  while (dependencies.now() < deadline) {
    const endpoint = await dependencies.readEndpoint();
    if (
      endpoint !== undefined &&
      dependencies.processExists(endpoint.pid) &&
      (await dependencies.probe(endpoint))
    ) {
      try {
        const launch = await dependencies.mint(endpoint);
        return {
          version: REMOTE_LAUNCH_PROTOCOL_VERSION,
          host: endpoint.host,
          port: endpoint.port,
          ...launch,
        };
      } catch (error) {
        // A gateway may have been replaced between discovery and minting.
        // Re-read owner-only state until the same startup deadline expires.
        lastMintError = error;
      }
    }
    await dependencies.delay(POLL_INTERVAL_MS);
  }
  const detail =
    lastMintError instanceof Error ? ` ${lastMintError.message}` : "";
  throw new Error(`browser-tty did not publish a remote launch in time.${detail}`);
}

interface RemoteLaunchArguments {
  readonly hold: boolean;
}

export function parseRemoteLaunchArguments(
  arguments_: readonly string[],
): RemoteLaunchArguments {
  const remaining = [...arguments_];
  const jsonIndex = remaining.indexOf("--json");
  if (jsonIndex < 0) {
    throw new Error("Usage: browser-tty-remote-launch --json [--hold]");
  }
  remaining.splice(jsonIndex, 1);
  let hold = false;
  const holdIndex = remaining.indexOf("--hold");
  if (holdIndex >= 0) {
    hold = true;
    remaining.splice(holdIndex, 1);
  }
  if (remaining.length > 0 || arguments_.filter((item) => item === "--json").length !== 1) {
    throw new Error("Usage: browser-tty-remote-launch --json [--hold]");
  }
  return { hold };
}

export async function holdRemoteLaunch(stdin: NodeJS.ReadableStream): Promise<void> {
  const stream = stdin as NodeJS.ReadStream;
  if (stream.readableEnded || stream.destroyed) return;
  await new Promise<void>((resolveHold) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      stdin.off("end", finish);
      stdin.off("close", finish);
      resolveHold();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
    stdin.once("end", finish);
    stdin.once("close", finish);
    stdin.resume();
  });
}

async function run(): Promise<void> {
  const parsed = parseRemoteLaunchArguments(process.argv.slice(2));
  const xdgRuntimeDirectory = process.env.XDG_RUNTIME_DIR;
  if (!xdgRuntimeDirectory) {
    throw new Error("XDG_RUNTIME_DIR is unavailable; log in through a user session first.");
  }
  const runtimeDirectory =
    process.env.BROWSER_TTY_RUNTIME_DIR ?? join(xdgRuntimeDirectory, "browser-tty");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  const systemctl = process.env.BROWSER_TTY_SYSTEMCTL ?? "systemctl";
  const service = process.env.BROWSER_TTY_SYSTEMD_SERVICE ?? "browser-tty.service";

  const material = await prepareRemoteLaunch({
    startService: async () => {
      await execFileAsync(systemctl, ["--user", "start", service]);
    },
    readEndpoint: () => readPrivateEndpoint(endpointPath),
    processExists,
    probe: probeEndpoint,
    mint: mintRemoteLaunchTicket,
    delay: (milliseconds) =>
      new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds)),
    now: Date.now,
  });
  process.stdout.write(`${JSON.stringify(material)}\n`);
  if (parsed.hold) await holdRemoteLaunch(process.stdin);
}

if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  void run().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`browser-tty-remote-launch: ${message}\n`);
    process.exitCode = 1;
  });
}
