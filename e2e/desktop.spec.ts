import { expect, test } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import WebSocket from "ws";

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

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
}

function websocketStatus(url: string, origin: string, token: string): Promise<number> {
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
    expect(launchedUrl).toBe(`${origin}/#token=${endpoint.token}`);

    const response = await page.goto(launchedUrl);
    expect(response?.ok()).toBe(true);
    expect(response?.headers()["cache-control"]).toBe("no-store");
    await expect(page.getByTestId("connection-status")).toContainText(/connected/i);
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
