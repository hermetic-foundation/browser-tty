import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const port = process.env.BROWSER_TTY_E2E_PORT;
if (port === undefined) throw new Error("BROWSER_TTY_E2E_PORT is required");

const configuredPtyCommand =
  process.env.BROWSER_TTY_E2E_PTY_COMMAND?.trim() || undefined;
const configuredPtyArguments =
  process.env.BROWSER_TTY_E2E_PTY_ARGS?.trim();
const configuredPtyCwd = process.env.BROWSER_TTY_E2E_PTY_CWD?.trim();

const environment = {
  ...process.env,
  HOST: "127.0.0.1",
  PORT: port,
  BROWSER_TTY_COMMAND: configuredPtyCommand || process.execPath,
  BROWSER_TTY_ARGS:
    configuredPtyCommand === undefined
      ? JSON.stringify([
          fileURLToPath(
            new URL("./fixtures/terminal-fixture.mjs", import.meta.url),
          ),
        ])
      : configuredPtyArguments || "[]",
  BROWSER_TTY_CWD:
    configuredPtyCwd || fileURLToPath(new URL("..", import.meta.url)),
  BROWSER_TTY_E2E_RESTART: "1",
  // The packaged gateway defaults to systemd transient workers. E2E owns its
  // isolated process tree and deliberately uses the gateway's direct worker.
  BROWSER_TTY_WORKER_LAUNCHER: "",
  E2E_WORKER_IDENTITY: "isolated-worker-environment",
};

let child;
let stopping = false;
const gatewayCommand = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND ?? process.execPath;
const gatewayArguments = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND === undefined
  ? [fileURLToPath(new URL("../dist/server/index.js", import.meta.url))]
  : [];

function start() {
  child = spawn(gatewayCommand, gatewayArguments, {
    env: environment,
    stdio: "inherit",
  });
  child.once("error", (error) => {
    process.stderr.write(`E2E gateway failed: ${error.message}\n`);
    process.exitCode = 1;
  });
  child.once("exit", (code, signal) => {
    if (!stopping && code === 75 && signal === null) {
      start();
      return;
    }
    if (!stopping) process.exitCode = code ?? 1;
  });
}

function stop(signal) {
  if (stopping) return;
  stopping = true;
  if (child?.exitCode === null && child.signalCode === null) child.kill(signal);
}

process.once("SIGINT", () => stop("SIGINT"));
process.once("SIGTERM", () => stop("SIGTERM"));
start();
