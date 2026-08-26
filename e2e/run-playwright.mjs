import { spawn } from "node:child_process";
import {
  chmod,
  cp,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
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

async function makePrivateWritableTree(path) {
  await chmod(path, 0o700);
  const entries = await readdir(path, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(path, entry.name);
      if (entry.isDirectory()) await makePrivateWritableTree(entryPath);
      else if (!entry.isSymbolicLink()) await chmod(entryPath, 0o600);
    }),
  );
}

const root = await mkdtemp(join(tmpdir(), "browser-tty-e2e-"));
const config = join(root, "config");
const cache = join(root, "cache");
const data = join(root, "data");
const home = join(root, "home");
const runtime = join(root, "runtime");
const state = join(root, "state");
const temporary = join(root, "tmp");
const ipc = join("/tmp", `browser-tty-e2e-ipc-${process.pid}`);
const serverRuntime = join(runtime, "test-server");
const appearanceConfigDirectory = join(config, "browser-tty");
const appearanceConfig = join(appearanceConfigDirectory, "config.toml");
const appearanceData = join(data, "browser-tty");
const appearanceAssetSource = process.env.BROWSER_TTY_BUILTIN_DATA_ROOT;
if (
  appearanceAssetSource === undefined ||
  !isAbsolute(appearanceAssetSource)
) {
  throw new Error(
    "BROWSER_TTY_BUILTIN_DATA_ROOT must name the Nix-built appearance assets; run E2E inside `nix develop`.",
  );
}
await Promise.all(
  [
    config,
    cache,
    data,
    home,
    runtime,
    state,
    temporary,
    ipc,
  ].map((path) =>
    mkdir(path, { mode: 0o700, recursive: true }),
  ),
);
await Promise.all(
  [appearanceConfigDirectory, appearanceData].map((path) =>
    mkdir(path, { mode: 0o700 }),
  ),
);
for (const entry of await readdir(appearanceAssetSource)) {
  await cp(join(appearanceAssetSource, entry), join(appearanceData, entry), {
    recursive: true,
  });
}
await makePrivateWritableTree(appearanceData);
await writeFile(appearanceConfig, "version = 1\n", { mode: 0o600 });

const port = await availableLoopbackPort();
const environment = {
  ...process.env,
  HOST: "127.0.0.1",
  PORT: String(port),
  BROWSER_TTY_E2E_PORT: String(port),
  BROWSER_TTY_SESSION_RUNTIME_DIR: serverRuntime,
  BROWSER_TTY_IPC_DIR: ipc,
  HOME: home,
  TMPDIR: temporary,
  XDG_CACHE_HOME: cache,
  XDG_CONFIG_HOME: config,
  XDG_DATA_HOME: data,
  XDG_RUNTIME_DIR: runtime,
  XDG_STATE_HOME: state,
};
for (const variable of [
  "XDG_CONFIG_DIRS",
  "XDG_DATA_DIRS",
  "BROWSER_TTY_CONFIG",
  "BROWSER_TTY_CONFIG_ISOLATED",
  "BROWSER_TTY_DATA_DIRS",
  "BROWSER_TTY_SYSTEM_DATA_ROOT",
  "BROWSER_TTY_BUILTIN_DATA_ROOT",
]) {
  delete environment[variable];
}
Object.assign(environment, {
  BROWSER_TTY_CONFIG: appearanceConfig,
  BROWSER_TTY_CONFIG_ISOLATED: "1",
  BROWSER_TTY_DATA_DIRS: JSON.stringify([appearanceData]),
  BROWSER_TTY_BUILTIN_DATA_ROOT: appearanceData,
  BROWSER_TTY_E2E_ROOT: root,
  BROWSER_TTY_E2E_CONFIG_FILE: appearanceConfig,
  BROWSER_TTY_E2E_DATA_ROOT: appearanceData,
  BROWSER_TTY_E2E_STATE_HOME: state,
});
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
async function stopOwnedWorkers() {
  const sessions = join(serverRuntime, "sessions");
  let entries = [];
  try {
    entries = await readdir(sessions, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(entries.filter((entry) => entry.isDirectory() && /^[a-f0-9]{32}$/.test(entry.name)).map(async (entry) => {
    try {
      const metadata = JSON.parse(await readFile(join(sessions, entry.name, "worker.json"), "utf8"));
      if (metadata.sessionId !== entry.name || !Number.isInteger(metadata.pid) || metadata.pid < 1) return;
      const environment = await readFile(`/proc/${metadata.pid}/environ`, "utf8");
      if (
        !environment.includes("BROWSER_TTY_E2E_RESTART=1\0") ||
        !environment.includes(`BROWSER_TTY_SESSION_RUNTIME_DIR=${serverRuntime}\0`)
      ) return;
      process.kill(metadata.pid, "SIGTERM");
    } catch {
      // The worker may already have exited and cleaned its metadata.
    }
  }));
}
try {
  result = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
} finally {
  process.removeListener("SIGINT", forwardInterrupt);
  process.removeListener("SIGTERM", forwardTermination);
  await stopOwnedWorkers();
  await rm(root, { recursive: true, force: true });
  await rm(ipc, { recursive: true, force: true });
}

if (result.signal !== null) {
  process.kill(process.pid, result.signal);
} else {
  process.exitCode = result.code ?? 1;
}
