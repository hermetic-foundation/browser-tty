import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

async function availableLoopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Unable to allocate an isolated E2E port");
  }
  await new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
  return address.port;
}

const root = await mkdtemp(join(tmpdir(), "browser-tty-e2e-"));
const config = join(root, "config");
const cache = join(root, "cache");
const runtime = join(root, "runtime");
const temporary = join(root, "tmp");
await Promise.all(
  [config, cache, runtime, temporary].map((path) =>
    mkdir(path, { mode: 0o700 }),
  ),
);

const port = await availableLoopbackPort();
const environment = {
  ...process.env,
  HOST: "127.0.0.1",
  PORT: String(port),
  BROWSER_TTY_E2E_PORT: String(port),
  TMPDIR: temporary,
  XDG_CACHE_HOME: cache,
  XDG_CONFIG_HOME: config,
  XDG_RUNTIME_DIR: runtime,
};
delete environment.BROWSER_TTY_ALLOWED_ORIGINS;
delete environment.BROWSER_TTY_RUNTIME_DIR;
delete environment.BROWSER_TTY_TOKEN;

const playwrightCli = fileURLToPath(import.meta.resolve("@playwright/test/cli"));
const child = spawn(
  process.execPath,
  [playwrightCli, "test", ...process.argv.slice(2)],
  { env: environment, stdio: "inherit" },
);

const forwardSignal = (signal) => {
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
};
const forwardInterrupt = () => forwardSignal("SIGINT");
const forwardTermination = () => forwardSignal("SIGTERM");
process.once("SIGINT", forwardInterrupt);
process.once("SIGTERM", forwardTermination);

let result;
try {
  result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
} finally {
  process.removeListener("SIGINT", forwardInterrupt);
  process.removeListener("SIGTERM", forwardTermination);
  await rm(root, { recursive: true, force: true });
}

if (result.signal !== null) {
  process.kill(process.pid, result.signal);
} else {
  process.exitCode = result.code ?? 1;
}
