import { execFile } from "node:child_process";
import { join } from "node:path";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { EndpointState } from "../server/runtime-state.js";
import { windowUrl } from "../shared/window-url.js";
import {
  probeEndpoint,
  readPrivateEndpoint,
} from "./endpoint-discovery.js";

export { probeEndpoint, readPrivateEndpoint };

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 50;
const OPENER_TIMEOUT_MS = 5_000;
const OPENER_MAX_BUFFER_BYTES = 16 * 1024;

export interface LauncherDependencies {
  startService(): Promise<void>;
  readEndpoint(): Promise<EndpointState | undefined>;
  processExists(pid: number): boolean;
  probe(endpoint: EndpointState): Promise<boolean>;
  open(url: string): Promise<void>;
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

export function endpointUrl(endpoint: EndpointState): string {
  return windowUrl(`http://${endpoint.host}:${endpoint.port}/#token=${encodeURIComponent(endpoint.token)}`);
}

export async function openDesktopBrowser(
  opener: string,
  url: string,
): Promise<void> {
  try {
    await execFileAsync(opener, [url], {
      timeout: OPENER_TIMEOUT_MS,
      maxBuffer: OPENER_MAX_BUFFER_BYTES,
    });
  } catch {
    // execFile errors include argv and captured stderr. The fragment contains
    // the long-lived gateway bearer, so never propagate the original error.
    throw new Error("Unable to open the browser terminal.");
  }
}

export async function launchBrowserTerminal(
  dependencies: LauncherDependencies,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  await dependencies.startService();
  const deadline = dependencies.now() + timeoutMs;
  while (dependencies.now() < deadline) {
    const endpoint = await dependencies.readEndpoint();
    if (
      endpoint !== undefined &&
      dependencies.processExists(endpoint.pid) &&
      (await dependencies.probe(endpoint))
    ) {
      const url = endpointUrl(endpoint);
      await dependencies.open(url);
      return url;
    }
    await dependencies.delay(POLL_INTERVAL_MS);
  }
  throw new Error("browser-tty did not publish a healthy endpoint in time.");
}

async function run(): Promise<void> {
  const xdgRuntimeDirectory = process.env.XDG_RUNTIME_DIR;
  if (!xdgRuntimeDirectory) {
    throw new Error("XDG_RUNTIME_DIR is unavailable; log in through a user session first.");
  }
  const runtimeDirectory =
    process.env.BROWSER_TTY_RUNTIME_DIR ?? join(xdgRuntimeDirectory, "browser-tty");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  const systemctl = process.env.BROWSER_TTY_SYSTEMCTL ?? "systemctl";
  const service = process.env.BROWSER_TTY_SYSTEMD_SERVICE ?? "browser-tty.service";
  const opener = process.env.BROWSER_TTY_OPEN_COMMAND ?? "xdg-open";

  await launchBrowserTerminal({
    startService: async () => {
      await execFileAsync(systemctl, ["--user", "start", service]);
    },
    readEndpoint: () => readPrivateEndpoint(endpointPath),
    processExists,
    probe: probeEndpoint,
    open: (url) => openDesktopBrowser(opener, url),
    delay: (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    now: Date.now,
  });
}

if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  void run().catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`browser-tty-launch: ${message}\n`);
    const notifier = process.env.BROWSER_TTY_NOTIFY_COMMAND ?? "notify-send";
    try {
      await execFileAsync(notifier, ["browser-tty failed to start", message]);
    } catch {
      // A desktop notification is best effort; stderr remains authoritative.
    }
    process.exitCode = 1;
  });
}
