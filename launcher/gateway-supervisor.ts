import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, lstat, open, readFile, rename } from "node:fs/promises";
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

let child: ChildProcess | undefined;
let stopping = false;
let replacing = false;
let preservedEndpoint: EndpointState | undefined;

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
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(endpoint)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, recoveryPath);
}

async function preserveEndpoint(endpoint: EndpointState): Promise<void> {
  preservedEndpoint = endpoint;
  await writeRecoveryEndpoint(endpoint);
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
  void rememberEndpoint(gateway);
  gateway.once("error", (error) => {
    process.stderr.write(`browser-tty gateway failed: ${error.message}\n`);
    if (stopping) process.exit(1);
  });
  gateway.once("exit", (code, signal) => {
    void handleGatewayExit(gateway, code, signal);
  });
}

async function handleGatewayExit(
  gateway: ChildProcess,
  code: number | null,
  signal: NodeJS.Signals | null,
): Promise<void> {
  if (child === gateway) child = undefined;
  await recoverEndpoint(gateway);
  if (stopping) {
    process.exit(code ?? (signal === null ? 1 : 0));
    return;
  }
  replacing = false;
  startGateway();
}

async function replaceGateway(): Promise<void> {
  if (stopping || replacing || child === undefined) return;
  replacing = true;
  const endpoint = await readPrivateEndpoint(endpointPath);
  if (endpoint !== undefined && endpoint.pid === child.pid) {
    await preserveEndpoint(endpoint);
  }
  if (preservedEndpoint === undefined) {
    process.stderr.write(
      "browser-tty supervisor: endpoint is not ready; reload deferred\n",
    );
    replacing = false;
    return;
  }
  child.kill("SIGTERM");
}

function stop(signal: NodeJS.Signals): void {
  if (stopping) return;
  stopping = true;
  if (child === undefined) process.exit(0);
  else child.kill(signal);
}

process.on("SIGHUP", () => void replaceGateway());
process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));
void (async () => {
  const endpoint =
    (await readPrivateEndpoint(recoveryPath)) ??
    (await readPrivateEndpoint(endpointPath));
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
