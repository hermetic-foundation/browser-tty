import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, lstat, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  parseEndpointState,
  type EndpointState,
} from "../server/runtime-state.js";

const endpointPollIntervalMs = 25;
const endpointReadyTimeoutMs = 10_000;

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

const gatewayCommand = requiredEnvironment("BROWSER_TTY_GATEWAY_COMMAND");
const runtimeDirectory = requiredEnvironment("BROWSER_TTY_RUNTIME_DIR");
const endpointPath = join(runtimeDirectory, "endpoint.json");
const recoveryPath = join(runtimeDirectory, "supervisor-endpoint.json");
const managedRuntimeDirectory = (process.env.RUNTIME_DIRECTORY ?? "")
  .split(":")
  .includes(runtimeDirectory);

let child: ChildProcess | undefined;
let stopping = false;
let replacing = false;
let retainRecoveryWhenStopping = false;
let preservedEndpoint: EndpointState | undefined;
let recoveryOperations: Promise<void> = Promise.resolve();

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readPrivateEndpoint(path: string): Promise<EndpointState | undefined> {
  try {
    const status = await lstat(path);
    if (
      !status.isFile() ||
      status.isSymbolicLink() ||
      status.uid !== process.getuid?.() ||
      (status.mode & 0o077) !== 0 ||
      status.size > 16 * 1024
    ) {
      return undefined;
    }
    return parseEndpointState(
      JSON.parse(await readFile(path, "utf8")) as unknown,
    );
  } catch {
    return undefined;
  }
}

async function writeRecoveryEndpoint(endpoint: EndpointState): Promise<void> {
  const temporaryPath = join(
    runtimeDirectory,
    `.supervisor-endpoint-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(endpoint)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, recoveryPath);
  } catch (error) {
    try {
      await rm(temporaryPath, { force: true });
    } catch {}
    throw error;
  }
}

function serializeRecoveryOperation<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const result = recoveryOperations.then(operation, operation);
  recoveryOperations = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function preserveEndpoint(
  endpoint: EndpointState,
  duringShutdown = false,
): Promise<void> {
  return serializeRecoveryOperation(async () => {
    if (stopping && !duringShutdown) return;
    await writeRecoveryEndpoint(endpoint);
    preservedEndpoint = endpoint;
  });
}

function clearRecoveryEndpoint(): Promise<void> {
  return serializeRecoveryOperation(async () => {
    preservedEndpoint = undefined;
    await rm(recoveryPath, { force: true });
  });
}

function reportSupervisorError(context: string, error: unknown): void {
  process.stderr.write(
    `browser-tty supervisor ${context}: ${error instanceof Error ? error.message : String(error)}\n`,
  );
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function rememberEndpoint(gateway: ChildProcess): Promise<void> {
  const deadline = Date.now() + endpointReadyTimeoutMs;
  while (!stopping && gateway.exitCode === null && Date.now() < deadline) {
    const endpoint = await readPrivateEndpoint(endpointPath);
    if (endpoint !== undefined && endpoint.pid === gateway.pid) {
      await preserveEndpoint(endpoint);
      return;
    }
    await delay(endpointPollIntervalMs);
  }
}

async function recoverEndpoint(gateway: ChildProcess): Promise<void> {
  const endpoint = await readPrivateEndpoint(endpointPath);
  if (endpoint !== undefined && endpoint.pid === gateway.pid) {
    await preserveEndpoint(endpoint);
  }
}

function startGateway(): void {
  if (stopping) return;
  const environment = { ...process.env };
  delete environment.LISTEN_FDS;
  delete environment.LISTEN_PID;
  if (preservedEndpoint !== undefined) {
    environment.PORT = String(preservedEndpoint.port);
    environment.BROWSER_TTY_TOKEN = preservedEndpoint.token;
    environment.BROWSER_TTY_NONCE = preservedEndpoint.nonce;
    environment.BROWSER_TTY_PRESERVE_ENDPOINT = "1";
  }
  const gateway = spawn(gatewayCommand, [], {
    env: environment,
    stdio: "inherit",
  });
  child = gateway;
  let spawnError: Error | undefined;
  void rememberEndpoint(gateway).catch((error: unknown) =>
    reportSupervisorError("state update failed", error),
  );
  gateway.once("error", (error) => {
    spawnError = error;
  });
  gateway.once("close", (code, signal) => {
    if (spawnError !== undefined) {
      if (child === gateway) child = undefined;
      stopping = true;
      replacing = false;
      reportSupervisorError("gateway failed", spawnError);
      process.exit(1);
      return;
    }
    void handleGatewayExit(gateway, code, signal).catch(
      (error: unknown) => {
        reportSupervisorError("gateway exit handling failed", error);
        process.exit(1);
      },
    );
  });
}

async function handleGatewayExit(
  gateway: ChildProcess,
  code: number | null,
  signal: NodeJS.Signals | null,
): Promise<void> {
  if (child === gateway) child = undefined;
  if (stopping) {
    try {
      if (retainRecoveryWhenStopping) await recoveryOperations;
      else await clearRecoveryEndpoint();
      process.exit(code ?? (signal === null ? 1 : 0));
    } catch (error) {
      reportSupervisorError("cleanup failed", error);
      process.exit(1);
    }
    return;
  }
  await recoverEndpoint(gateway);
  replacing = false;
  startGateway();
}

async function replaceGateway(): Promise<void> {
  const target = child;
  if (stopping || replacing || target === undefined) return;
  replacing = true;
  const endpoint = await readPrivateEndpoint(endpointPath);
  if (endpoint !== undefined && endpoint.pid === target.pid) {
    try {
      await preserveEndpoint(endpoint);
    } catch (error) {
      if (child === target) replacing = false;
      throw error;
    }
  }
  if (stopping || child !== target) return;
  if (preservedEndpoint === undefined) {
    process.stderr.write(
      "browser-tty supervisor: endpoint is not ready; reload deferred\n",
    );
    replacing = false;
    return;
  }
  target.kill("SIGTERM");
}

async function stop(
  signal: NodeJS.Signals,
  retainRecovery: boolean,
): Promise<void> {
  if (stopping) return;
  stopping = true;
  retainRecoveryWhenStopping = retainRecovery;
  const target = child;
  if (target !== undefined) {
    let gatewaySignal = signal;
    if (retainRecovery) {
      try {
        const endpoint = await readPrivateEndpoint(endpointPath);
        if (endpoint !== undefined && endpoint.pid === target.pid) {
          await preserveEndpoint(endpoint, true);
        } else {
          await recoveryOperations;
        }
        const recovery = await readPrivateEndpoint(recoveryPath);
        if (
          recovery === undefined ||
          recovery.pid !== target.pid ||
          (endpoint !== undefined &&
            (recovery.host !== endpoint.host ||
              recovery.port !== endpoint.port ||
              recovery.token !== endpoint.token ||
              recovery.nonce !== endpoint.nonce))
        ) {
          throw new Error("no durable endpoint is available for restart");
        }
      } catch (error) {
        reportSupervisorError("restart state update failed", error);
        // A hard gateway stop deliberately leaves endpoint.json and its stale
        // lock behind. The replacement supervisor can validate and reclaim
        // that state even when the dedicated recovery write is unavailable.
        gatewaySignal = "SIGKILL";
      }
    }
    if (child === target) target.kill(gatewaySignal);
    return;
  }
  try {
    if (retainRecovery) await recoveryOperations;
    else await clearRecoveryEndpoint();
    process.exit(0);
  } catch (error) {
    reportSupervisorError("cleanup failed", error);
    process.exit(1);
  }
}

process.on("SIGHUP", () => {
  void replaceGateway().catch((error: unknown) =>
    reportSupervisorError("reload failed", error),
  );
});
// SIGTERM is a true service stop and removes discovery state immediately.
process.once("SIGTERM", () => {
  void stop("SIGTERM", false);
});
// RestartKillSignal uses a signal the pre-handoff supervisor did not handle.
// During the first upgrade that process exits without deleting its recovery
// document; current supervisors turn the same signal into a graceful gateway
// handoff when systemd owns the runtime directory.
process.once("SIGUSR2", () => {
  void stop("SIGTERM", managedRuntimeDirectory);
});
// SIGINT remains an explicit standalone shutdown with immediate state cleanup.
process.once("SIGINT", () => {
  void stop("SIGINT", false);
});
void (async () => {
  const endpoint =
    (await readPrivateEndpoint(endpointPath)) ??
    (await readPrivateEndpoint(recoveryPath));
  if (stopping) return;
  if (endpoint !== undefined && !processExists(endpoint.pid)) {
    preservedEndpoint = endpoint;
  }
  startGateway();
})().catch((error: unknown) => {
  process.stderr.write(
    `browser-tty supervisor failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
