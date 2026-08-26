import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
  type Stats,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { parse } from "smol-toml";

interface Endpoint {
  readonly version: 1;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly pid: number;
  readonly nonce: string;
  readonly token: string;
}

interface GatewayFixture {
  readonly root: string;
  readonly appConfigDirectory: string;
  readonly configFile: string;
  readonly configHome: string;
  readonly endpointFile: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly ipcDirectory: string;
  readonly runtimeDirectory: string;
  readonly systemConfigHome: string;
}

interface ManagedProcess {
  readonly child: ChildProcess;
  readonly stderr: () => string;
  readonly stdout: () => string;
  readonly spawnError: () => Error | undefined;
}

interface CommandResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
  readonly stdout: string;
}

interface AppearanceSnapshot {
  readonly revision: string;
  readonly font: { readonly preset: string; readonly size: number };
  readonly theme: { readonly preset: string };
  readonly background: {
    readonly preset: string;
    readonly shade: number;
  };
}

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const terminalFixture = fileURLToPath(
  new URL("./fixtures/terminal-fixture.mjs", import.meta.url),
);
const dataRoot = requiredEnvironment("BROWSER_TTY_E2E_DATA_ROOT");
const DEFAULT_CONFIG = `version = 2

[terminal.font]
preset = "jetbrains-mono-nerd"
size = 14
line_height = 1.4
features = ["liga", "calt"]

[appearance]
default_profile = "default"
theme = "default"

[appearance.background]
preset = "solid"
shade = 0.55
fps = 30
render_scale = 0.75

[appearance.profiles.default]
label = "Default"
`;
const DEFAULT_DOCUMENT = {
  version: 2,
  terminal: {
    font: {
      preset: "jetbrains-mono-nerd",
      size: 14,
      line_height: 1.4,
      features: ["liga", "calt"],
    },
  },
  appearance: {
    default_profile: "default",
    theme: "default",
    background: {
      preset: "solid",
      shade: 0.55,
      fps: 30,
      render_scale: 0.75,
    },
    profiles: {
      default: { label: "Default" },
    },
  },
};
let temporaryFileSequence = 0;

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be provided by e2e/run-playwright.mjs`);
  }
  return value;
}

function serverInvocation(): { readonly command: string; readonly args: string[] } {
  const packaged = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND;
  return packaged === undefined
    ? { command: process.execPath, args: ["dist/server/index.js"] }
    : { command: packaged, args: [] };
}

async function createGatewayFixture(prefix: string): Promise<GatewayFixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const configHome = join(root, "config");
  const systemConfigHome = join(root, "system-config");
  const runtimeHome = join(root, "runtime");
  const runtimeDirectory = join(runtimeHome, "browser-tty");
  const appConfigDirectory = join(configHome, "browser-tty");
  const configFile = join(appConfigDirectory, "config.toml");
  const endpointFile = join(runtimeDirectory, "endpoint.json");
  const home = join(root, "home");
  const cache = join(root, "cache");
  const state = join(root, "state");
  const temporary = join(root, "tmp");
  const dataHome = join(root, "data");
  const systemDataHome = join(root, "system-data");
  // Unix-domain socket paths are limited to roughly 108 bytes on Linux. Nix
  // gives TMPDIR a deeply nested path, so session IPC needs its own short,
  // test-owned root just like the suite's primary server.
  const ipcDirectory = await mkdtemp(
    join("/tmp", "browser-tty-default-config-ipc-"),
  );
  await Promise.all(
    [
      configHome,
      systemConfigHome,
      runtimeHome,
      home,
      cache,
      state,
      temporary,
      dataHome,
      systemDataHome,
    ].map((path) => mkdir(path, { mode: 0o700, recursive: true })),
  );

  return {
    root,
    appConfigDirectory,
    configFile,
    configHome,
    endpointFile,
    ipcDirectory,
    runtimeDirectory,
    systemConfigHome,
    environment: {
      ...process.env,
      HOME: home,
      HOST: "127.0.0.1",
      PORT: "0",
      TMPDIR: temporary,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_DIRS: systemConfigHome,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_DIRS: systemDataHome,
      XDG_DATA_HOME: dataHome,
      XDG_RUNTIME_DIR: runtimeHome,
      XDG_STATE_HOME: state,
      BROWSER_TTY_ARGS: JSON.stringify([terminalFixture]),
      BROWSER_TTY_BUILTIN_DATA_ROOT: dataRoot,
      BROWSER_TTY_COMMAND: process.execPath,
      BROWSER_TTY_CONFIG: "",
      BROWSER_TTY_CONFIG_ISOLATED: "0",
      BROWSER_TTY_CWD: repositoryRoot,
      BROWSER_TTY_DATA_DIRS: JSON.stringify([dataRoot]),
      BROWSER_TTY_E2E_RESTART: "",
      BROWSER_TTY_IPC_DIR: ipcDirectory,
      BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
      BROWSER_TTY_SESSION_RUNTIME_DIR: join(runtimeHome, "sessions"),
      BROWSER_TTY_SYSTEM_DATA_ROOT: "",
      BROWSER_TTY_WORKER_LAUNCHER: "",
      E2E_WORKER_IDENTITY: "default-config-e2e",
    },
  };
}

async function cleanupFixture(fixture: GatewayFixture): Promise<void> {
  await Promise.all([
    rm(fixture.root, { force: true, recursive: true }),
    rm(fixture.ipcDirectory, { force: true, recursive: true }),
  ]);
}

function spawnManaged(
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv,
): ManagedProcess {
  const invocation = serverInvocation();
  const child = spawn(invocation.command, [...invocation.args, ...arguments_], {
    cwd: repositoryRoot,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let spawnError: Error | undefined;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => (stdout += chunk));
  child.stderr?.on("data", (chunk: string) => (stderr += chunk));
  child.once("error", (error) => (spawnError = error));
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    spawnError: () => spawnError,
  };
}

function spawnGateway(
  fixture: GatewayFixture,
  overrides: NodeJS.ProcessEnv = {},
): ManagedProcess {
  return spawnManaged([], { ...fixture.environment, ...overrides });
}

async function waitForEndpoint(
  path: string,
  process_: ManagedProcess,
): Promise<Endpoint> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const spawnError = process_.spawnError();
    if (spawnError !== undefined) throw spawnError;
    if (
      process_.child.exitCode !== null ||
      process_.child.signalCode !== null
    ) {
      throw new Error(
        `Gateway exited before publishing ${path}: ${process_.stderr()}${process_.stdout()}`,
      );
    }
    try {
      const endpoint = JSON.parse(await readFile(path, "utf8")) as Endpoint;
      if (
        endpoint.version === 1 &&
        endpoint.host === "127.0.0.1" &&
        Number.isInteger(endpoint.port) &&
        endpoint.port > 0
      ) {
        return endpoint;
      }
    } catch {
      // Publication is atomic, but the parent directory may not exist yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Timed out waiting for ${path}: ${process_.stderr()}${process_.stdout()}`,
  );
}

async function waitForExit(
  child: ChildProcess,
  timeoutMilliseconds = 10_000,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      child.off("exit", onExit);
    };
    const onExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      cleanup();
      resolve({ code, signal });
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out waiting for process ${child.pid ?? "unknown"} to exit`,
        ),
      );
    }, timeoutMilliseconds);
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
    }
  });
}

async function stop(process_: ManagedProcess): Promise<void> {
  const child = process_.child;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGINT");
  try {
    await waitForExit(child);
  } catch (error) {
    child.kill("SIGKILL");
    await waitForExit(child).catch(() => undefined);
    throw error;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function stableFileIdentity(status: Stats): object {
  return {
    ino: status.ino,
    mode: status.mode,
    mtimeMs: status.mtimeMs,
    size: status.size,
  };
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  temporaryFileSequence += 1;
  const temporary = join(
    dirname(path),
    `.config.toml.default-e2e-${process.pid}-${temporaryFileSequence}`,
  );
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}

async function readAppearance(
  origin: string,
  token: string,
): Promise<AppearanceSnapshot> {
  const response = await fetch(`${origin}/api/v1/appearance`, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) {
    throw new Error(`Appearance request returned HTTP ${response.status}`);
  }
  return response.json() as Promise<AppearanceSnapshot>;
}

async function runConfigCli(
  fixture: GatewayFixture,
  arguments_: readonly string[],
  overrides: NodeJS.ProcessEnv = {},
): Promise<CommandResult> {
  const environment = { ...fixture.environment, ...overrides };
  // Nix and Playwright can export both variables; keep stderr specific to the
  // browser-tty command under test.
  delete environment.FORCE_COLOR;
  delete environment.NO_COLOR;
  const process_ = spawnManaged(
    ["config", ...arguments_],
    environment,
  );
  const result = await waitForExit(process_.child);
  return {
    ...result,
    stdout: process_.stdout(),
    stderr: process_.stderr(),
  };
}

function configWithFontSize(size: number): string {
  return DEFAULT_CONFIG.replace("size = 14", `size = ${size}`);
}

function terminalPids(text: string): string[] {
  return [...text.matchAll(/PTY_PID:(\d+)/gu)].map((match) => match[1]!);
}

async function openTerminal(
  page: Page,
  endpoint: Endpoint,
): Promise<{ readonly origin: string; readonly firstPtyPid: string }> {
  const origin = `http://${endpoint.host}:${endpoint.port}`;
  const response = await page.goto(`${origin}/#token=${endpoint.token}`);
  expect(response?.ok()).toBe(true);
  await expect(page.getByTestId("connection-status")).toContainText(
    /connected/i,
  );
  const terminal = page.getByTestId("terminal");
  const input = page.getByTestId("terminal-input");
  await input.focus();
  await page.keyboard.type("identity");
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => terminalPids(await terminal.innerText()))
    .not.toEqual([]);
  const firstPtyPid = terminalPids(await terminal.innerText()).at(-1);
  if (firstPtyPid === undefined) throw new Error("PTY identity was not rendered");
  return { origin, firstPtyPid };
}

test.describe("default XDG configuration startup", () => {
  test.describe.configure({ mode: "serial" });

  test("normal gateway startup seeds a private full config and hot reloads it without replacing the PTY", async ({
    page,
  }) => {
    const fixture = await createGatewayFixture("browser-tty-default-config-e2e-");
    const gateway = spawnGateway(fixture);
    let restartedGateway: ManagedProcess | undefined;
    try {
      expect(await pathExists(fixture.configFile)).toBe(false);
      const endpoint = await waitForEndpoint(fixture.endpointFile, gateway);
      const configStatus = await stat(fixture.configFile);
      expect(configStatus.isFile()).toBe(true);
      expect(configStatus.mode & 0o777).toBe(0o600);
      expect((await stat(fixture.appConfigDirectory)).mode & 0o777).toBe(0o700);
      expect(parse(await readFile(fixture.configFile, "utf8"))).toEqual(
        DEFAULT_DOCUMENT,
      );
      expect(await readdir(fixture.appConfigDirectory)).toEqual(["config.toml"]);

      const { origin, firstPtyPid } = await openTerminal(page, endpoint);
      const appearanceCookie = (await page.context().cookies(
        `${origin}/api/v1/appearance`,
      )).find(
        ({ name }) => name.startsWith("browser_tty_appearance_"),
      );
      expect(appearanceCookie).toMatchObject({
        httpOnly: true,
        path: "/api/v1/appearance",
        sameSite: "Strict",
        secure: false,
      });
      const shell = page.locator(".terminal-shell");
      const terminal = page.getByTestId("terminal");
      const input = page.getByTestId("terminal-input");
      const initialRevision = await shell.getAttribute(
        "data-appearance-revision",
      );
      expect(initialRevision).toMatch(/^[a-f0-9]{64}$/u);
      expect(await readAppearance(origin, endpoint.token)).toMatchObject({
        font: { preset: "jetbrains-mono-nerd", size: 14 },
        theme: { preset: "default" },
        background: {
          preset: "solid",
          shade: 0.55,
        },
      });

      await atomicWrite(fixture.configFile, configWithFontSize(18));
      await expect
        .poll(async () => (await readAppearance(origin, endpoint.token)).font.size)
        .toBe(18);
      await expect
        .poll(() => shell.getAttribute("data-appearance-revision"))
        .not.toBe(initialRevision);
      await expect
        .poll(() =>
          shell.evaluate((element) =>
            element.style.getPropertyValue("--terminal-font-size"),
          ),
        )
        .toBe("18px");

      const priorIdentityCount = terminalPids(await terminal.innerText()).length;
      await input.focus();
      await page.keyboard.type("identity");
      await page.keyboard.press("Enter");
      await expect
        .poll(async () => terminalPids(await terminal.innerText()).length)
        .toBeGreaterThan(priorIdentityCount);
      expect(terminalPids(await terminal.innerText()).at(-1)).toBe(firstPtyPid);
      expect(JSON.parse(await readFile(fixture.endpointFile, "utf8"))).toEqual(
        endpoint,
      );

      const retainedRevision = await shell.getAttribute(
        "data-appearance-revision",
      );
      expect(retainedRevision).toMatch(/^[a-f0-9]{64}$/u);
      await rm(fixture.configFile);
      await expect
        .poll(() => gateway.stderr())
        .toContain("browser-tty appearance reload rejected:");
      expect(gateway.stderr()).toContain(
        "requires a readable appearance configuration file",
      );
      expect(await pathExists(fixture.configFile)).toBe(false);
      expect(await readAppearance(origin, endpoint.token)).toMatchObject({
        revision: retainedRevision,
        font: { size: 18 },
      });
      expect(await shell.getAttribute("data-appearance-revision")).toBe(
        retainedRevision,
      );

      const identitiesBeforeDeletionProbe = terminalPids(
        await terminal.innerText(),
      ).length;
      await input.focus();
      await page.keyboard.type("identity");
      await page.keyboard.press("Enter");
      await expect
        .poll(async () => terminalPids(await terminal.innerText()).length)
        .toBeGreaterThan(identitiesBeforeDeletionProbe);
      expect(terminalPids(await terminal.innerText()).at(-1)).toBe(firstPtyPid);
      expect(JSON.parse(await readFile(fixture.endpointFile, "utf8"))).toEqual(
        endpoint,
      );

      await page.close();
      await stop(gateway);
      expect(await pathExists(fixture.configFile)).toBe(false);
      expect(await pathExists(fixture.endpointFile)).toBe(false);

      restartedGateway = spawnGateway(fixture);
      const restartedEndpoint = await waitForEndpoint(
        fixture.endpointFile,
        restartedGateway,
      );
      expect(await pathExists(fixture.configFile)).toBe(true);
      expect(parse(await readFile(fixture.configFile, "utf8"))).toEqual(
        DEFAULT_DOCUMENT,
      );
      expect(restartedGateway.stdout()).toContain(
        `browser-tty created default configuration at ${fixture.configFile}`,
      );
      expect(restartedEndpoint.pid).not.toBe(endpoint.pid);
      expect(restartedEndpoint.token).not.toBe(endpoint.token);
      const restartedOrigin =
        `http://${restartedEndpoint.host}:${restartedEndpoint.port}`;
      expect(await readAppearance(restartedOrigin, restartedEndpoint.token)).toMatchObject({
        font: { preset: "jetbrains-mono-nerd", size: 14 },
      });
      await stop(restartedGateway);
    } finally {
      if (!page.isClosed()) await page.close();
      await (restartedGateway === undefined
        ? Promise.resolve()
        : stop(restartedGateway).catch(() => undefined));
      await stop(gateway).catch(() => undefined);
      await cleanupFixture(fixture);
    }
  });

  test("concurrent normal gateways race safely to one complete default config", async () => {
    const fixture = await createGatewayFixture(
      "browser-tty-default-config-race-e2e-",
    );
    const gateways = Array.from({ length: 6 }, (_, index) => {
      const runtimeDirectory = join(fixture.root, `runtime-${index}`);
      return {
        endpoint: join(runtimeDirectory, "endpoint.json"),
        process: spawnGateway(fixture, {
          BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
          BROWSER_TTY_SESSION_RUNTIME_DIR: join(
            fixture.root,
            `sessions-${index}`,
          ),
        }),
      };
    });
    try {
      await Promise.all(
        gateways.map(({ endpoint, process }) =>
          waitForEndpoint(endpoint, process),
        ),
      );
      expect(parse(await readFile(fixture.configFile, "utf8"))).toEqual(
        DEFAULT_DOCUMENT,
      );
      expect((await stat(fixture.configFile)).mode & 0o777).toBe(0o600);
      expect((await stat(fixture.appConfigDirectory)).mode & 0o777).toBe(0o700);
      expect(await readdir(fixture.appConfigDirectory)).toEqual(["config.toml"]);
      expect(
        gateways.every(
          ({ process }) =>
            process.child.exitCode === null &&
            process.child.signalCode === null,
        ),
      ).toBe(true);
    } finally {
      await Promise.all(gateways.map(({ process }) => stop(process).catch(() => undefined)));
      await cleanupFixture(fixture);
    }
  });

  test("existing user and system layers are preserved and suppress user seeding", async () => {
    const userFixture = await createGatewayFixture(
      "browser-tty-existing-user-config-e2e-",
    );
    const userConfig = "version = 1\n[terminal.font]\nsize = 19\n";
    await mkdir(userFixture.appConfigDirectory, { mode: 0o750 });
    await writeFile(userFixture.configFile, userConfig, { mode: 0o640 });
    const userBefore = stableFileIdentity(await stat(userFixture.configFile));
    const userGateway = spawnGateway(userFixture);
    try {
      const endpoint = await waitForEndpoint(
        userFixture.endpointFile,
        userGateway,
      );
      const origin = `http://${endpoint.host}:${endpoint.port}`;
      expect((await readAppearance(origin, endpoint.token)).font.size).toBe(19);
      expect(await readFile(userFixture.configFile, "utf8")).toBe(userConfig);
      expect(stableFileIdentity(await stat(userFixture.configFile))).toEqual(
        userBefore,
      );
      expect((await stat(userFixture.appConfigDirectory)).mode & 0o777).toBe(
        0o750,
      );
    } finally {
      await stop(userGateway).catch(() => undefined);
      await cleanupFixture(userFixture);
    }

    const systemFixture = await createGatewayFixture(
      "browser-tty-existing-system-config-e2e-",
    );
    const systemDirectory = join(
      systemFixture.systemConfigHome,
      "browser-tty",
    );
    const systemConfigFile = join(systemDirectory, "config.toml");
    const systemConfig = "version = 1\n[terminal.font]\nsize = 20\n";
    await mkdir(systemDirectory, { mode: 0o755 });
    await writeFile(systemConfigFile, systemConfig, { mode: 0o644 });
    const systemBefore = stableFileIdentity(await stat(systemConfigFile));
    const systemGateway = spawnGateway(systemFixture);
    try {
      const endpoint = await waitForEndpoint(
        systemFixture.endpointFile,
        systemGateway,
      );
      const origin = `http://${endpoint.host}:${endpoint.port}`;
      expect((await readAppearance(origin, endpoint.token)).font.size).toBe(20);
      expect(await pathExists(systemFixture.configFile)).toBe(false);
      expect(await readFile(systemConfigFile, "utf8")).toBe(systemConfig);
      expect(stableFileIdentity(await stat(systemConfigFile))).toEqual(
        systemBefore,
      );
    } finally {
      await stop(systemGateway).catch(() => undefined);
      await cleanupFixture(systemFixture);
    }
  });

  test("isolated and explicit startup never seed ordinary XDG configuration", async () => {
    const isolatedFixture = await createGatewayFixture(
      "browser-tty-isolated-default-config-e2e-",
    );
    const isolatedGateway = spawnGateway(isolatedFixture, {
      BROWSER_TTY_CONFIG_ISOLATED: "1",
    });
    try {
      const endpoint = await waitForEndpoint(
        isolatedFixture.endpointFile,
        isolatedGateway,
      );
      const origin = `http://${endpoint.host}:${endpoint.port}`;
      expect((await readAppearance(origin, endpoint.token)).font.size).toBe(14);
      expect(await pathExists(isolatedFixture.configFile)).toBe(false);
    } finally {
      await stop(isolatedGateway).catch(() => undefined);
      await cleanupFixture(isolatedFixture);
    }

    const explicitFixture = await createGatewayFixture(
      "browser-tty-explicit-default-config-e2e-",
    );
    const explicitFile = join(explicitFixture.root, "explicit.toml");
    const explicitConfig = "version = 1\n[terminal.font]\nsize = 21\n";
    await writeFile(explicitFile, explicitConfig, { mode: 0o640 });
    const explicitBefore = stableFileIdentity(await stat(explicitFile));
    const explicitGateway = spawnGateway(explicitFixture, {
      BROWSER_TTY_CONFIG: explicitFile,
      BROWSER_TTY_CONFIG_ISOLATED: "1",
    });
    try {
      const endpoint = await waitForEndpoint(
        explicitFixture.endpointFile,
        explicitGateway,
      );
      const origin = `http://${endpoint.host}:${endpoint.port}`;
      expect((await readAppearance(origin, endpoint.token)).font.size).toBe(21);
      expect(await pathExists(explicitFixture.configFile)).toBe(false);
      expect(await readFile(explicitFile, "utf8")).toBe(explicitConfig);
      expect(stableFileIdentity(await stat(explicitFile))).toEqual(
        explicitBefore,
      );
    } finally {
      await stop(explicitGateway).catch(() => undefined);
      await cleanupFixture(explicitFixture);
    }
  });

  test("dangling symlinks and FIFO config paths fail promptly without repair", async () => {
    test.skip(process.platform === "win32", "requires POSIX symbolic links and FIFOs");

    const danglingFixture = await createGatewayFixture(
      "browser-tty-dangling-default-config-e2e-",
    );
    const missingTarget = join(danglingFixture.root, "missing-target.toml");
    await mkdir(danglingFixture.appConfigDirectory, { mode: 0o700 });
    await symlink(missingTarget, danglingFixture.configFile);
    const danglingGateway = spawnGateway(danglingFixture);
    try {
      const result = await waitForExit(danglingGateway.child, 3_000);
      expect(result).toMatchObject({ signal: null });
      expect(result.code).not.toBe(0);
      expect(danglingGateway.stderr()).toContain(
        "requires a readable appearance configuration file",
      );
      expect(danglingGateway.stdout()).not.toContain(
        "created default configuration",
      );
      expect((await lstat(danglingFixture.configFile)).isSymbolicLink()).toBe(
        true,
      );
      expect(await pathExists(missingTarget)).toBe(false);
      expect(await pathExists(danglingFixture.endpointFile)).toBe(false);
    } finally {
      await stop(danglingGateway).catch(() => undefined);
      await cleanupFixture(danglingFixture);
    }

    const fifoFixture = await createGatewayFixture(
      "browser-tty-fifo-default-config-e2e-",
    );
    await mkdir(fifoFixture.appConfigDirectory, { mode: 0o700 });
    const fifoCreation = spawnSync("mkfifo", [fifoFixture.configFile], {
      encoding: "utf8",
    });
    expect(fifoCreation).toMatchObject({ signal: null, status: 0 });
    expect(fifoCreation.error).toBeUndefined();
    const fifoGateway = spawnGateway(fifoFixture);
    try {
      const result = await waitForExit(fifoGateway.child, 3_000);
      expect(result).toMatchObject({ signal: null });
      expect(result.code).not.toBe(0);
      expect(fifoGateway.stderr()).toContain(fifoFixture.configFile);
      expect(fifoGateway.stderr()).toContain(
        "configuration must be a regular file",
      );
      expect(fifoGateway.stdout()).not.toContain(
        "created default configuration",
      );
      expect((await lstat(fifoFixture.configFile)).isFIFO()).toBe(true);
      expect(await pathExists(fifoFixture.endpointFile)).toBe(false);
    } finally {
      await stop(fifoGateway).catch(() => undefined);
      await cleanupFixture(fifoFixture);
    }

    const linkedFifoFixture = await createGatewayFixture(
      "browser-tty-linked-fifo-default-config-e2e-",
    );
    const fifoTarget = join(linkedFifoFixture.root, "target.fifo");
    const linkedFifoCreation = spawnSync("mkfifo", [fifoTarget], {
      encoding: "utf8",
    });
    expect(linkedFifoCreation).toMatchObject({ signal: null, status: 0 });
    expect(linkedFifoCreation.error).toBeUndefined();
    await mkdir(linkedFifoFixture.appConfigDirectory, { mode: 0o700 });
    await symlink(fifoTarget, linkedFifoFixture.configFile);
    const linkedFifoGateway = spawnGateway(linkedFifoFixture);
    try {
      const result = await waitForExit(linkedFifoGateway.child, 3_000);
      expect(result).toMatchObject({ signal: null });
      expect(result.code).not.toBe(0);
      expect(linkedFifoGateway.stderr()).toContain(
        linkedFifoFixture.configFile,
      );
      expect(linkedFifoGateway.stderr()).toContain(
        "configuration must be a regular file",
      );
      expect(linkedFifoGateway.stdout()).not.toContain(
        "created default configuration",
      );
      expect(
        (await lstat(linkedFifoFixture.configFile)).isSymbolicLink(),
      ).toBe(true);
      expect((await lstat(fifoTarget)).isFIFO()).toBe(true);
      expect(await pathExists(linkedFifoFixture.endpointFile)).toBe(false);
    } finally {
      await stop(linkedFifoGateway).catch(() => undefined);
      await cleanupFixture(linkedFifoFixture);
    }
  });

  test("invalid, missing, unavailable, and uncreatable configs fail without repair or fallback", async () => {
    const invalidFixture = await createGatewayFixture(
      "browser-tty-invalid-default-config-e2e-",
    );
    const invalidConfig = "version = 1\nunknown = true\n";
    await mkdir(invalidFixture.appConfigDirectory, { mode: 0o700 });
    await writeFile(invalidFixture.configFile, invalidConfig, { mode: 0o600 });
    const invalidGateway = spawnGateway(invalidFixture);
    try {
      const result = await waitForExit(invalidGateway.child);
      expect(result.signal).toBeNull();
      expect(result.code).not.toBe(0);
      expect(invalidGateway.stderr()).toContain(invalidFixture.configFile);
      expect(invalidGateway.stderr()).toContain("unknown key: unknown");
      expect(await readFile(invalidFixture.configFile, "utf8")).toBe(
        invalidConfig,
      );
      expect(await pathExists(invalidFixture.endpointFile)).toBe(false);
    } finally {
      await stop(invalidGateway).catch(() => undefined);
      await cleanupFixture(invalidFixture);
    }

    const missingFixture = await createGatewayFixture(
      "browser-tty-missing-explicit-config-e2e-",
    );
    const missingExplicit = join(missingFixture.root, "missing.toml");
    const missingGateway = spawnGateway(missingFixture, {
      BROWSER_TTY_CONFIG: missingExplicit,
      BROWSER_TTY_CONFIG_ISOLATED: "1",
    });
    try {
      const result = await waitForExit(missingGateway.child);
      expect(result.signal).toBeNull();
      expect(result.code).not.toBe(0);
      expect(missingGateway.stderr()).toContain(missingExplicit);
      expect(await pathExists(missingExplicit)).toBe(false);
      expect(await pathExists(missingFixture.configFile)).toBe(false);
      expect(await pathExists(missingFixture.endpointFile)).toBe(false);
    } finally {
      await stop(missingGateway).catch(() => undefined);
      await cleanupFixture(missingFixture);
    }

    const unavailableFixture = await createGatewayFixture(
      "browser-tty-unavailable-default-config-e2e-",
    );
    const unavailableGateway = spawnGateway(unavailableFixture, {
      HOME: "",
      XDG_CONFIG_HOME: "relative-config-home",
    });
    try {
      const result = await waitForExit(unavailableGateway.child, 3_000);
      expect(result).toMatchObject({ signal: null });
      expect(result.code).not.toBe(0);
      expect(unavailableGateway.stderr()).toContain(
        "requires a readable appearance configuration file",
      );
      expect(unavailableGateway.stdout()).not.toContain(
        "created default configuration",
      );
      expect(await pathExists(unavailableFixture.configFile)).toBe(false);
      expect(await pathExists(unavailableFixture.endpointFile)).toBe(false);
    } finally {
      await stop(unavailableGateway).catch(() => undefined);
      await cleanupFixture(unavailableFixture);
    }

    const blockedFixture = await createGatewayFixture(
      "browser-tty-blocked-default-config-e2e-",
    );
    if (process.getuid?.() === 0) {
      await writeFile(blockedFixture.appConfigDirectory, "directory blocker", {
        mode: 0o600,
      });
    } else {
      await mkdir(blockedFixture.appConfigDirectory, { mode: 0o500 });
    }
    const blockedGateway = spawnGateway(blockedFixture);
    try {
      const result = await waitForExit(blockedGateway.child);
      expect(result.signal).toBeNull();
      expect(result.code).not.toBe(0);
      expect(blockedGateway.stderr()).toContain(
        blockedFixture.appConfigDirectory,
      );
      expect(await pathExists(blockedFixture.configFile)).toBe(false);
      expect(await pathExists(blockedFixture.endpointFile)).toBe(false);
    } finally {
      await stop(blockedGateway).catch(() => undefined);
      await chmod(blockedFixture.appConfigDirectory, 0o700).catch(() => undefined);
      await cleanupFixture(blockedFixture);
    }
  });

  test("configuration inspection commands remain read-only", async () => {
    const fixture = await createGatewayFixture(
      "browser-tty-default-config-cli-e2e-",
    );
    try {
      for (const arguments_ of [
        ["paths", "--json"],
        ["check", "--json"],
        ["dump", "--json"],
      ] as const) {
        const result = await runConfigCli(fixture, arguments_);
        expect(result).toMatchObject({ code: 0, signal: null, stderr: "" });
        expect(result.stdout).not.toBe("");
        expect(await pathExists(fixture.configFile)).toBe(false);
      }
    } finally {
      await cleanupFixture(fixture);
    }
  });
});
