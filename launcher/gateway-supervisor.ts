import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEndpointState, type EndpointState } from "../server/runtime-state.js";

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

const gatewayCommand = requiredEnvironment("BROWSER_TTY_GATEWAY_COMMAND");
const runtimeDirectory = requiredEnvironment("BROWSER_TTY_RUNTIME_DIR");

let child: ChildProcess | undefined;
let stopping = false;
let replacing = false;
let preservedEndpoint: EndpointState | undefined;

async function readEndpoint(): Promise<EndpointState | undefined> {
  try {
    return parseEndpointState(
      JSON.parse(await readFile(join(runtimeDirectory, "endpoint.json"), "utf8")) as unknown,
    );
  } catch {
    return undefined;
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
  const gateway = spawn(gatewayCommand, [], { env: environment, stdio: "inherit" });
  child = gateway;
  gateway.once("error", (error) => {
    process.stderr.write(`browser-tty gateway failed: ${error.message}\n`);
    if (stopping) process.exit(1);
  });
  gateway.once("exit", (code, signal) => {
    child = undefined;
    if (stopping) {
      process.exit(code ?? (signal === null ? 1 : 0));
      return;
    }
    replacing = false;
    startGateway();
  });
}

async function replaceGateway(): Promise<void> {
  if (stopping || replacing || child === undefined) return;
  replacing = true;
  preservedEndpoint = await readEndpoint();
  if (preservedEndpoint === undefined) {
    process.stderr.write("browser-tty supervisor: endpoint is not ready; reload deferred\n");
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
startGateway();
