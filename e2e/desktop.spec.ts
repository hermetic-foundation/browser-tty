import { expect, test } from "@playwright/test";
import { remoteWindowUrl } from "../shared/remote-window-url.js";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import WebSocket from "ws";
import { writeRemoteBootstrap } from "../launcher/remote-bootstrap.js";

interface Endpoint {
  version: 1;
  host: "127.0.0.1";
  port: number;
  pid: number;
  nonce: string;
  token: string;
}

function serverInvocation(): { command: string; args: string[] } {
  const packaged = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND;
  return packaged
    ? { command: packaged, args: [] }
    : { command: process.execPath, args: ["dist/server/index.js"] };
}

function launcherInvocation(): { command: string; args: string[] } {
  const packaged = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND;
  return packaged
    ? { command: join(dirname(packaged), "browser-tty-launch"), args: [] }
    : { command: process.execPath, args: ["dist/launcher/index.js"] };
}

function remoteLauncherInvocation(): { command: string; args: string[] } {
  const packaged = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND;
  return packaged
    ? {
        command: join(dirname(packaged), "browser-tty-remote-launch"),
        args: ["--json"],
      }
    : {
        command: process.execPath,
        args: ["dist/launcher/remote-launch.js", "--json"],
      };
}

function supervisorInvocation(): { command: string; args: string[] } {
  const packaged = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND;
  return packaged
    ? { command: join(dirname(packaged), "browser-tty-supervisor"), args: [] }
    : {
        command: process.execPath,
        args: ["dist/launcher/gateway-supervisor.js"],
      };
}

async function waitForEndpoint(path: string): Promise<Endpoint> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(path, "utf8")) as Endpoint;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error("Timed out waiting for dynamic endpoint discovery");
}

async function waitForReplacementEndpoint(
  path: string,
  previousPid: number,
): Promise<Endpoint> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const endpoint = JSON.parse(await readFile(path, "utf8")) as Endpoint;
      if (endpoint.pid !== previousPid) return endpoint;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    "Timed out waiting for the supervisor to replace the gateway",
  );
}

interface ChildExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

async function waitForChildExit(
  child: ChildProcess,
  timeoutMilliseconds = 10_000,
  signal?: NodeJS.Signals,
): Promise<ChildExit> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }

  return await new Promise<ChildExit>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(deadline);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      cleanup();
      resolve({ code, signal });
    };
    const deadline = setTimeout(() => {
      cleanup();
      child.kill("SIGKILL");
      reject(
        new Error(
          `Timed out after ${timeoutMilliseconds}ms waiting for process ${child.pid ?? "unknown"} to stop`,
        ),
      );
    }, timeoutMilliseconds);

    child.once("error", onError);
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
    } else if (signal !== undefined) {
      child.kill(signal);
    }
  });
}

function stop(
  child: ChildProcess,
  timeoutMilliseconds = 10_000,
  signal: NodeJS.Signals = "SIGTERM",
): Promise<ChildExit> {
  return waitForChildExit(child, timeoutMilliseconds, signal);
}

async function waitForProcessToDisappear(
  pid: number,
  timeoutMilliseconds = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Timed out after ${timeoutMilliseconds}ms waiting for process ${pid} to disappear`,
  );
}

function websocketStatus(
  url: string,
  origin: string,
  token: string,
): Promise<number> {
  const encoded = Buffer.from(token, "utf8").toString("base64url");
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      url,
      ["browser-tty", `browser-tty.auth.${encoded}`],
      { origin },
    );
    socket.once("open", () => {
      socket.close();
      resolve(101);
    });
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    socket.once("error", reject);
  });
}

function websocketAppearanceCookie(
  url: string,
  origin: string,
  token: string,
): Promise<string> {
  const encoded = Buffer.from(token, "utf8").toString("base64url");
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      url,
      ["browser-tty", `browser-tty.auth.${encoded}`],
      { origin },
    );
    let setCookie = "";
    socket.once("upgrade", (response) => {
      setCookie = response.headers["set-cookie"]?.join("; ") ?? "";
    });
    socket.once("open", () => {
      socket.close();
      resolve(setCookie);
    });
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      reject(new Error(`WebSocket returned HTTP ${response.statusCode}`));
    });
    socket.once("error", reject);
  });
}

function websocketResumeAppearanceCookie(
  url: string,
  origin: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, ["browser-tty", "browser-tty.resume." + "A".repeat(43)], { origin });
    let setCookie = "";
    socket.once("upgrade", (response) => {
      setCookie = response.headers["set-cookie"]?.join("; ") ?? "";
    });
    socket.once("open", () => {
      socket.close();
      resolve(setCookie);
    });
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      reject(new Error(`WebSocket returned HTTP ${response.statusCode}`));
    });
    socket.once("error", reject);
  });
}

function heartbeatRoundTrip(
  url: string,
  origin: string,
  token: string,
): Promise<void> {
  const encoded = Buffer.from(token, "utf8").toString("base64url");
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      url,
      ["browser-tty", `browser-tty.auth.${encoded}`],
      { origin },
    );
    const deadline = setTimeout(
      () => reject(new Error("Gateway heartbeat acknowledgement timed out")),
      5_000,
    );
    socket.once("error", reject);
    socket.once("open", () => {
      socket.send(JSON.stringify({ type: "heartbeat", nonce: 7 }));
    });
    socket.on("message", (data, binary) => {
      if (binary) return;
      const control = JSON.parse(data.toString()) as {
        type?: string;
        nonce?: number;
      };
      if (control.type !== "heartbeat-ack" || control.nonce !== 7) return;
      clearTimeout(deadline);
      socket.close(1000);
      resolve();
    });
  });
}

test("desktop flow discovers, authenticates, launches, and uses an ephemeral service", async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-desktop-e2e-"));
  const runtimeDirectory = join(root, "runtime", "browser-tty");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  const invocation = serverInvocation();
  const child = spawn(invocation.command, invocation.args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
      BROWSER_TTY_WORKER_LAUNCHER: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));

  try {
    const endpoint = await waitForEndpoint(endpointPath);
    const origin = `http://${endpoint.host}:${endpoint.port}`;
    expect(endpoint.port).toBeGreaterThan(0);
    expect(endpoint.pid).toBe(child.pid);
    expect((await stat(runtimeDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(endpointPath)).mode & 0o777).toBe(0o600);
    expect(output).not.toContain(endpoint.token);

    expect((await fetch(`${origin}/healthz`)).status).toBe(403);
    expect(
      (
        await fetch(`${origin}/healthz`, {
          headers: {
            Authorization: `Bearer ${endpoint.token}`,
            "X-Browser-TTY-Nonce": "00000000000000000000000000000000",
          },
        })
      ).status,
    ).toBe(403);
    expect(
      await websocketStatus(
        `ws://${endpoint.host}:${endpoint.port}/terminal?cols=80&rows=24`,
        origin,
        "incorrect authentication token",
      ),
    ).toBe(403);
    const appearanceCookie = await websocketAppearanceCookie(
      `ws://${endpoint.host}:${endpoint.port}/terminal?cols=80&rows=24`,
      origin,
      endpoint.token,
    );
    expect(appearanceCookie).toContain("Path=/api/v1/appearance");
    expect(appearanceCookie).toContain("HttpOnly");
    expect(appearanceCookie).not.toContain(endpoint.token);
    const forgedResumeCookie = await websocketResumeAppearanceCookie(
      `ws://${endpoint.host}:${endpoint.port}/terminal?cols=80&rows=24&protocol=2` +
        `&sessionId=${"a".repeat(32)}`,
      origin,
    );
    expect(forgedResumeCookie).toBe("");

    const capturePath = join(root, "opened-url");
    const commandPath = join(root, "launcher-command");
    await writeFile(
      commandPath,
      `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nconst url = process.argv.find((value) => value.startsWith("http://"));\nif (url) writeFileSync(process.env.BROWSER_TTY_CAPTURE, url);\n`,
    );
    await chmod(commandPath, 0o700);
    const launcher = launcherInvocation();
    const launcherProcess = spawn(launcher.command, launcher.args, {
      cwd: process.cwd(),
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: join(root, "runtime"),
        BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
        BROWSER_TTY_SYSTEMCTL: commandPath,
        BROWSER_TTY_OPEN_COMMAND: commandPath,
        BROWSER_TTY_NOTIFY_COMMAND: commandPath,
        BROWSER_TTY_CAPTURE: capturePath,
      },
      stdio: "pipe",
    });
    const launcherExit = await new Promise<number | null>((resolve) =>
      launcherProcess.once("exit", resolve),
    );
    expect(launcherExit).toBe(0);
    const launchedUrl = await readFile(capturePath, "utf8");
    expect(new URL(launchedUrl).hostname).toMatch(/^browser-tty-[a-f0-9]{32}\.localhost$/);
    expect(new URL(launchedUrl).hash).toBe(`#token=${endpoint.token}`);

    const response = await page.goto(launchedUrl);
    expect(response?.ok()).toBe(true);
    expect(response?.headers()["cache-control"]).toBe("no-store");
    await expect(page.getByTestId("connection-status")).toContainText(
      /connected/i,
    );
    const input = page.getByTestId("terminal-input");
    await input.focus();
    await page.keyboard.type("echo DESKTOP_E2E_OK");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("terminal")).toContainText("DESKTOP_E2E_OK");
    await expect(page).not.toHaveURL(/token=/);
  } finally {
    await stop(child);
  }

  await expect(stat(endpointPath)).rejects.toMatchObject({ code: "ENOENT" });
});

test("remote helper ticket opens one terminal without exposing the gateway bearer", async ({
  context,
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-remote-launch-e2e-"));
  const runtimeRoot = join(root, "runtime");
  const runtimeDirectory = join(runtimeRoot, "browser-tty");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
  const invocation = serverInvocation();
  const child = spawn(invocation.command, invocation.args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
      BROWSER_TTY_WORKER_LAUNCHER: "",
    },
    stdio: "ignore",
  });

  try {
    const endpoint = await waitForEndpoint(endpointPath);
    const origin = `http://${endpoint.host}:${endpoint.port}`;
    const systemctl = join(root, "systemctl-noop");
    await writeFile(
      systemctl,
      `#!${process.execPath}\nprocess.exit(0);\n`,
      { mode: 0o700 },
    );
    const opener = join(root, "opener-must-not-run");
    const openerMarker = join(root, "unexpected-opener-invocation");
    await writeFile(
      opener,
      `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(openerMarker)}, "invoked");\nprocess.exit(97);\n`,
      { mode: 0o700 },
    );
    const helperInvocation = remoteLauncherInvocation();
    const helper = spawn(helperInvocation.command, helperInvocation.args, {
      cwd: process.cwd(),
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: runtimeRoot,
        BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
        BROWSER_TTY_SYSTEMCTL: systemctl,
        BROWSER_TTY_OPEN_COMMAND: opener,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let helperStdout = "";
    let helperStderr = "";
    helper.stdout?.on("data", (chunk) => (helperStdout += String(chunk)));
    helper.stderr?.on("data", (chunk) => (helperStderr += String(chunk)));
    expect(await waitForChildExit(helper)).toEqual({ code: 0, signal: null });
    expect(helperStdout).not.toContain(endpoint.token);
    expect(helperStdout).not.toContain(endpoint.nonce);
    expect(helperStderr).not.toContain(endpoint.token);
    expect(helperStderr).not.toContain(endpoint.nonce);
    await expect(stat(openerMarker)).rejects.toMatchObject({ code: "ENOENT" });
    const launch = JSON.parse(helperStdout) as {
      version: number;
      host: string;
      port: number;
      ticket: string;
      expiresAt: number;
    };
    expect(launch).toMatchObject({
      version: 1,
      host: "127.0.0.1",
      port: endpoint.port,
    });
    expect(launch.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(launch.expiresAt).toBeGreaterThan(Date.now());

    const address = remoteWindowUrl(origin, launch.ticket);
    const bootstrapDirectory = await mkdtemp(join(root, "connect-"));
    await chmod(bootstrapDirectory, 0o700);
    const bootstrapUrl = await writeRemoteBootstrap(
      bootstrapDirectory,
      address,
    );
    expect(bootstrapUrl).not.toContain(launch.ticket);
    const response = await page.goto(bootstrapUrl);
    expect(response?.ok()).toBe(true);
    await expect(page.getByTestId("connection-status")).toContainText(
      /connected/i,
    );
    await expect(page).not.toHaveURL(/remote-launch-ticket=/);
    expect(
      await page.evaluate(() => ({
        gateway: window.sessionStorage.getItem("browser-tty.token"),
        remoteLaunch: window.sessionStorage.getItem(
          "browser-tty.remote-launch",
        ),
        values: Object.values(window.sessionStorage),
      })),
    ).toEqual({
      gateway: null,
      remoteLaunch: null,
      values: expect.not.arrayContaining([endpoint.token, endpoint.nonce]),
    });
    await expect(page.getByTestId("appearance-profile-select")).toHaveValue(
      "default",
    );
    const input = page.getByTestId("terminal-input");
    await input.focus();
    await page.keyboard.type("echo REMOTE_LAUNCH_E2E_OK");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("terminal")).toContainText(
      "REMOTE_LAUNCH_E2E_OK",
    );

    const replay = await context.newPage();
    await replay.goto(address);
    await expect(replay).not.toHaveURL(/remote-launch-ticket=/);
    await expect(replay.getByTestId("connection-status")).toContainText(
      /expired|already used/i,
    );
  } finally {
    await stop(child);
    await rm(root, { recursive: true, force: true });
  }
});

test("one-time actions open distinct terminal sessions", async ({
  context,
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-new-session-e2e-"));
  const runtimeDirectory = join(root, "runtime", "browser-tty");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  const openedWorkingDirectory = join(root, "opened-working-directory");
  const copiedWorkingDirectory = join(root, "copied-working-directory");
  await mkdir(openedWorkingDirectory);
  await mkdir(copiedWorkingDirectory);
  const invocation = serverInvocation();
  const child = spawn(invocation.command, invocation.args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
      BROWSER_TTY_COMMAND: process.execPath,
      BROWSER_TTY_ARGS: JSON.stringify([
        new URL("./fixtures/terminal-fixture.mjs", import.meta.url).pathname,
      ]),
      BROWSER_TTY_WORKER_LAUNCHER: "",
      E2E_WORKER_IDENTITY: "copied-new-session",
    },
    stdio: "ignore",
  });

  try {
    const endpoint = await waitForEndpoint(endpointPath);
    const origin = `http://${endpoint.host}:${endpoint.port}`;
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin,
    });
    await page.goto(`${origin}/#token=${endpoint.token}`);
    await expect(page.getByTestId("connection-status")).toContainText(
      /connected/i,
    );
    const sourceInput = page.getByTestId("terminal-input");
    await sourceInput.focus();
    await page.keyboard.type("identity");
    await page.keyboard.press("Enter");
    const sourceTerminal = page.getByTestId("terminal");
    await expect(sourceTerminal).toContainText("PTY_ENV:copied-new-session");
    const sourcePid = (await sourceTerminal.innerText()).match(/PTY_PID:(\d+)/)?.[1];
    expect(sourcePid).toBeDefined();
    await page.keyboard.type(`chdir ${openedWorkingDirectory}`);
    await page.keyboard.press("Enter");
    await expect(sourceTerminal).toContainText(`PTY_CWD:${openedWorkingDirectory}`);

    await sourceTerminal.click({ button: "right" });
    const openedPagePromise = context.waitForEvent("page");
    await page
      .getByTestId("terminal-context-menu")
      .getByRole("menuitem", { name: "Open new session in new tab" })
      .click();
    const openedPage = await openedPagePromise;
    await expect(openedPage.getByTestId("connection-status")).toContainText(
      /connected/i,
    );
    await expect(openedPage).not.toHaveURL(/new-session-ticket=/);
    expect(await openedPage.evaluate(() => window.opener)).toBeNull();
    const openedInput = openedPage.getByTestId("terminal-input");
    await openedInput.focus();
    await openedPage.keyboard.type("identity");
    await openedPage.keyboard.press("Enter");
    const openedTerminal = openedPage.getByTestId("terminal");
    await expect(openedTerminal).toContainText("PTY_ENV:copied-new-session");
    await expect(openedTerminal).toContainText(`PTY_CWD:${openedWorkingDirectory}`);
    const openedPid = (await openedTerminal.innerText()).match(/PTY_PID:(\d+)/)?.[1];
    expect(openedPid).toBeDefined();
    expect(openedPid).not.toBe(sourcePid);
    await expect(sourceTerminal).toContainText("PTY_ENV:copied-new-session");

    await sourceInput.focus();
    await page.keyboard.type(`chdir ${copiedWorkingDirectory}`);
    await page.keyboard.press("Enter");
    await expect(sourceTerminal).toContainText(`PTY_CWD:${copiedWorkingDirectory}`);

    await sourceTerminal.click({ button: "right" });
    await page
      .getByTestId("terminal-context-menu")
      .getByRole("menuitem", { name: "Copy new session address" })
      .click();
    const copiedAddressPattern = new RegExp(
      `^http://browser-tty-[a-f0-9]{32}\\.localhost:${endpoint.port}/#new-session-ticket=`,
    );
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toMatch(copiedAddressPattern);
    const copiedAddress = await page.evaluate(() =>
      navigator.clipboard.readText(),
    );
    expect(copiedAddress).not.toContain(endpoint.token);

    const newPage = await context.newPage();
    await newPage.goto(copiedAddress);
    await expect(newPage.getByTestId("connection-status")).toContainText(
      /connected/i,
    );
    await expect(newPage).not.toHaveURL(/new-session-ticket=/);
    const newInput = newPage.getByTestId("terminal-input");
    await newInput.focus();
    await newPage.keyboard.type("identity");
    await newPage.keyboard.press("Enter");
    const newTerminal = newPage.getByTestId("terminal");
    await expect(newTerminal).toContainText("PTY_ENV:copied-new-session");
    await expect(newTerminal).toContainText(`PTY_CWD:${copiedWorkingDirectory}`);
    const newPid = (await newTerminal.innerText()).match(/PTY_PID:(\d+)/)?.[1];
    expect(newPid).toBeDefined();
    expect(newPid).not.toBe(sourcePid);
    expect(newPid).not.toBe(openedPid);

    const replayPage = await context.newPage();
    await replayPage.goto(copiedAddress);
    await expect(replayPage.getByTestId("connection-status")).toContainText(
      /expired|already used/i,
    );
    await expect(replayPage).not.toHaveURL(/new-session-ticket=/);
  } finally {
    await stop(child);
  }
});

test("supervisor recovers reload and restart when recovery persistence fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-supervisor-write-e2e-"));
  const runtimeDirectory = join(root, "runtime", "browser-tty");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  const recoveryPath = join(runtimeDirectory, "supervisor-endpoint.json");
  const lockPath = join(runtimeDirectory, "service.lock");
  let gatewayCommand = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND;
  if (gatewayCommand === undefined) {
    gatewayCommand = join(root, "gateway-command");
    await writeFile(
      gatewayCommand,
      `#!${process.execPath}\nawait import(${JSON.stringify(new URL("../dist/server/index.js", import.meta.url).href)});\n`,
    );
    await chmod(gatewayCommand, 0o700);
  }
  const supervisor = supervisorInvocation();
  const supervisorEnvironment = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: "0",
    BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
    RUNTIME_DIRECTORY: runtimeDirectory,
    BROWSER_TTY_GATEWAY_COMMAND: gatewayCommand,
    BROWSER_TTY_WORKER_LAUNCHER: "",
  };
  let stderr = "";
  const spawnSupervisor = () => {
    const supervisorProcess = spawn(supervisor.command, supervisor.args, {
      cwd: process.cwd(),
      env: supervisorEnvironment,
      stdio: ["ignore", "ignore", "pipe"],
    });
    supervisorProcess.stderr?.on("data", (chunk) => (stderr += String(chunk)));
    return supervisorProcess;
  };
  let child = spawnSupervisor();
  let shutdown: ChildExit | undefined;

  try {
    const initial = await waitForEndpoint(endpointPath);
    expect(await waitForEndpoint(recoveryPath)).toEqual(initial);
    await rm(recoveryPath);
    await mkdir(recoveryPath);

    child.kill("SIGHUP");
    await expect
      .poll(() => stderr)
      .toContain("browser-tty supervisor reload failed:");
    expect((await stat(recoveryPath)).isDirectory()).toBe(true);
    expect(
      (await readdir(runtimeDirectory)).filter(
        (name) =>
          name.startsWith(".supervisor-endpoint-") && name.endsWith(".tmp"),
      ),
    ).toEqual([]);

    await rm(recoveryPath, { recursive: true });
    child.kill("SIGHUP");
    const replacement = await waitForReplacementEndpoint(
      endpointPath,
      initial.pid,
    );
    expect(replacement.port).toBe(initial.port);
    expect(replacement.token).toBe(initial.token);
    expect(replacement.nonce).toBe(initial.nonce);
    expect(
      await waitForReplacementEndpoint(recoveryPath, initial.pid),
    ).toEqual(replacement);

    await rm(recoveryPath);
    await mkdir(recoveryPath);
    expect(await stop(child, 5_000, "SIGUSR2")).toEqual({
      code: 0,
      signal: null,
    });
    await waitForProcessToDisappear(replacement.pid);
    await expect
      .poll(() => stderr)
      .toContain("browser-tty supervisor restart state update failed:");
    expect(JSON.parse(await readFile(endpointPath, "utf8"))).toEqual(replacement);

    await rm(recoveryPath, { recursive: true });
    child = spawnSupervisor();
    const recovered = await waitForReplacementEndpoint(
      endpointPath,
      replacement.pid,
    );
    expect(recovered.port).toBe(initial.port);
    expect(recovered.token).toBe(initial.token);
    expect(recovered.nonce).toBe(initial.nonce);
  } finally {
    try {
      if ((await stat(recoveryPath)).isDirectory()) {
        await rm(recoveryPath, { recursive: true });
      }
    } catch {}
    shutdown = await stop(child, 5_000, "SIGINT");
  }

  expect(shutdown).toEqual({ code: 0, signal: null });
  await expect(stat(endpointPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(recoveryPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
});

test("supervisor exits once when its gateway cannot be spawned", async () => {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-supervisor-error-e2e-"));
  const runtimeDirectory = join(root, "runtime", "browser-tty");
  const missingGateway = join(root, "missing-gateway");
  const supervisor = supervisorInvocation();
  const child = spawn(supervisor.command, supervisor.args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
      BROWSER_TTY_GATEWAY_COMMAND: missingGateway,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => (stderr += String(chunk)));

  const result = await waitForChildExit(child, 5_000);

  expect(result).toEqual({ code: 1, signal: null });
  await expect
    .poll(() => stderr, { timeout: 1_000 })
    .toContain("browser-tty supervisor gateway failed:");
  expect(stderr).toContain(missingGateway);
  expect(stderr.match(/browser-tty supervisor gateway failed:/g)).toHaveLength(
    1,
  );
});

test("supervisor preserves the endpoint and PTY across gateway and managed supervisor replacements", async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), "browser-tty-supervisor-e2e-"));
  const runtimeDirectory = join(root, "runtime", "browser-tty");
  const endpointPath = join(runtimeDirectory, "endpoint.json");
  const recoveryPath = join(runtimeDirectory, "supervisor-endpoint.json");
  const lockPath = join(runtimeDirectory, "service.lock");
  let gatewayCommand = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND;
  if (gatewayCommand === undefined) {
    gatewayCommand = join(root, "gateway-command");
    await writeFile(
      gatewayCommand,
      `#!${process.execPath}\nawait import(${JSON.stringify(new URL("../dist/server/index.js", import.meta.url).href)});\n`,
    );
    await chmod(gatewayCommand, 0o700);
  }
  const supervisor = supervisorInvocation();
  const supervisorEnvironment = {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      BROWSER_TTY_RUNTIME_DIR: runtimeDirectory,
      RUNTIME_DIRECTORY: runtimeDirectory,
      BROWSER_TTY_GATEWAY_COMMAND: gatewayCommand,
      BROWSER_TTY_COMMAND: process.execPath,
      BROWSER_TTY_ARGS: JSON.stringify([
        new URL("./fixtures/terminal-fixture.mjs", import.meta.url).pathname,
      ]),
      BROWSER_TTY_WORKER_LAUNCHER: "",
      E2E_WORKER_IDENTITY: "supervisor-recovery-environment",
  };
  const spawnSupervisor = () => spawn(supervisor.command, supervisor.args, {
    cwd: process.cwd(),
    env: supervisorEnvironment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let child = spawnSupervisor();
  let shutdown: ChildExit | undefined;

  try {
    const initial = await waitForEndpoint(endpointPath);
    const origin = `http://${initial.host}:${initial.port}`;
    await heartbeatRoundTrip(
      `ws://${initial.host}:${initial.port}/terminal?cols=80&rows=24`,
      origin,
      initial.token,
    );
    await page.goto(`${origin}/#token=${initial.token}`);
    await expect(page.getByTestId("connection-status")).toContainText(
      /connected/i,
    );
    const input = page.getByTestId("terminal-input");
    const terminal = page.getByTestId("terminal");
    await input.focus();
    await page.keyboard.type("identity");
    await page.keyboard.press("Enter");
    await expect(terminal).toContainText(
      "PTY_ENV:supervisor-recovery-environment",
    );
    const ptyPid = /PTY_PID:\d+/.exec(await terminal.innerText())?.[0];
    expect(ptyPid).toBeTruthy();

    process.kill(initial.pid, "SIGKILL");
    const replacement = await waitForReplacementEndpoint(
      endpointPath,
      initial.pid,
    );
    expect(replacement.port).toBe(initial.port);
    expect(replacement.token).toBe(initial.token);
    expect(replacement.nonce).toBe(initial.nonce);
    await expect(page.getByTestId("connection-status")).toContainText(
      /connected/i,
      {
        timeout: 15_000,
      },
    );
    await page.keyboard.type("identity");
    await page.keyboard.press("Enter");
    await expect(terminal).toContainText(ptyPid!);

    const persistedReplacement = await waitForReplacementEndpoint(
      recoveryPath,
      initial.pid,
    );
    expect(persistedReplacement).toEqual(replacement);

    await waitForChildExit(child, 5_000, "SIGKILL");
    process.kill(replacement.pid, "SIGKILL");
    await waitForProcessToDisappear(replacement.pid);
    await rm(endpointPath);
    await expect(stat(endpointPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(recoveryPath, "utf8"))).toEqual(
      replacement,
    );

    child = spawnSupervisor();
    const restarted = await waitForReplacementEndpoint(
      endpointPath,
      replacement.pid,
    );
    expect(restarted.port).toBe(initial.port);
    expect(restarted.token).toBe(initial.token);
    expect(restarted.nonce).toBe(initial.nonce);
    await expect(page.getByTestId("connection-status")).toContainText(/connected/i, {
      timeout: 15_000,
    });
    await page.keyboard.type("identity");
    await page.keyboard.press("Enter");
    await expect(terminal).toContainText(ptyPid!);

    const gracefulShutdown = await stop(child, 5_000, "SIGUSR2");
    expect(gracefulShutdown).toEqual({ code: 0, signal: null });
    await expect(page.getByTestId("connection-status")).toContainText(
      /^Reconnecting/i,
      { timeout: 15_000 },
    );
    expect(JSON.parse(await readFile(recoveryPath, "utf8"))).toEqual(restarted);

    child = spawnSupervisor();
    const managedRestart = await waitForReplacementEndpoint(
      endpointPath,
      restarted.pid,
    );
    expect(managedRestart.port).toBe(initial.port);
    expect(managedRestart.token).toBe(initial.token);
    expect(managedRestart.nonce).toBe(initial.nonce);
    await expect(page.getByTestId("connection-status")).toContainText(/connected/i, {
      timeout: 15_000,
    });
    await page.keyboard.type("echo AFTER_MANAGED_SUPERVISOR_RESTART");
    await page.keyboard.press("Enter");
    await expect(terminal).toContainText(
      "PTY_ECHO:AFTER_MANAGED_SUPERVISOR_RESTART",
    );
    const identityCount = (await terminal.innerText()).split(ptyPid!).length - 1;
    await page.keyboard.type("identity");
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await terminal.innerText()).split(ptyPid!).length - 1)
      .toBeGreaterThan(identityCount);
  } finally {
    shutdown = await stop(child, 5_000, "SIGINT");
  }

  expect(shutdown).toEqual({ code: 0, signal: null });
  await expect(stat(endpointPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(recoveryPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
});
