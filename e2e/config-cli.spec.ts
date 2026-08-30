import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

interface CommandResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be provided by e2e/run-playwright.mjs`);
  }
  return value;
}

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const serverEntry = join(repositoryRoot, "dist/server/index.js");
const explicitConfig = requiredEnvironment("BROWSER_TTY_E2E_CONFIG_FILE");
const dataRoot = requiredEnvironment("BROWSER_TTY_E2E_DATA_ROOT");
const stateHome = requiredEnvironment("BROWSER_TTY_E2E_STATE_HOME");

function runConfigCli(
  arguments_: readonly string[],
  overrides: NodeJS.ProcessEnv = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const environment = { ...process.env, ...overrides };
    // Nix and Playwright may set conflicting color variables. The CLI process
    // must have clean stderr so assertions describe browser-tty alone.
    delete environment.FORCE_COLOR;
    delete environment.NO_COLOR;
    const packaged = process.env.BROWSER_TTY_E2E_GATEWAY_COMMAND;
    const invocation = packaged === undefined
      ? { command: process.execPath, args: [serverEntry, "config", ...arguments_] }
      : { command: packaged, args: ["config", ...arguments_] };
    const child = spawn(
      invocation.command,
      invocation.args,
      {
        cwd: repositoryRoot,
        env: environment,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

let atomicFixtureSequence = 0;

async function atomicWriteFixture(path: string, contents: string): Promise<void> {
  atomicFixtureSequence += 1;
  const temporary = `${path}.e2e-${process.pid}-${atomicFixtureSequence}`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}

test("isolated config paths ignore hostile XDG discovery", async () => {
  const hostileRoot = join(stateHome, "hostile-xdg");
  const systemConfig = join(hostileRoot, "system-config");
  const userConfig = join(hostileRoot, "user-config");
  const systemData = join(hostileRoot, "system-data");
  const userData = join(hostileRoot, "user-data");
  await Promise.all([
    mkdir(join(systemConfig, "browser-tty"), { recursive: true }),
    mkdir(join(userConfig, "browser-tty"), { recursive: true }),
    mkdir(join(systemData, "browser-tty"), { recursive: true }),
    mkdir(join(userData, "browser-tty"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      join(systemConfig, "browser-tty/config.toml"),
      "version = 1\nunknown_system_key = true\n",
    ),
    writeFile(
      join(userConfig, "browser-tty/config.toml"),
      "version = 1\nunknown_user_key = true\n",
    ),
  ]);

  const result = await runConfigCli(["paths", "--json"], {
    HOME: join(hostileRoot, "home"),
    XDG_CONFIG_HOME: userConfig,
    XDG_CONFIG_DIRS: systemConfig,
    XDG_DATA_HOME: userData,
    XDG_DATA_DIRS: systemData,
  });

  expect(result).toMatchObject({ code: 0, signal: null, stderr: "" });
  expect(JSON.parse(result.stdout)).toEqual({
    isolated: true,
    configCandidates: [
      { path: explicitConfig, origin: "explicit", required: true },
    ],
    dataRoots: [dataRoot],
    warnings: [],
  });
});

test("config check and dump expose normalized isolated settings", async () => {
  const check = await runConfigCli(["check", "--json"]);
  expect(check).toMatchObject({ code: 0, signal: null, stderr: "" });
  const checked = JSON.parse(check.stdout);
  expect(checked).toEqual({
    valid: true,
    settings: {
      version: 3,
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
    },
    layerCount: 1,
    dataRootCount: 1,
    assetCount: 4,
    revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
    warnings: [],
  });

  const dump = await runConfigCli(["dump", "--json"]);
  expect(dump).toMatchObject({ code: 0, signal: null, stderr: "" });
  expect(JSON.parse(dump.stdout)).toEqual(checked.settings);
});

test("config check rejects an invalid explicit file", async () => {
  const invalidConfig = join(stateHome, "invalid-config.toml");
  await writeFile(invalidConfig, "version = 1\nunknown = true\n", {
    mode: 0o600,
  });

  const result = await runConfigCli(["check", "--config", invalidConfig]);

  expect(result.code).toBe(1);
  expect(result.signal).toBeNull();
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(invalidConfig);
  expect(result.stderr).toContain("unknown key: unknown");
});

test("config CLI merges system, user, and explicit XDG layers in precedence order", async () => {
  const precedenceRoot = join(stateHome, "xdg-precedence");
  const lowSystemRoot = join(precedenceRoot, "system-low");
  const highSystemRoot = join(precedenceRoot, "system-high");
  const userRoot = join(precedenceRoot, "user");
  const explicitPath = join(precedenceRoot, "explicit.toml");
  const lowSystemPath = join(lowSystemRoot, "browser-tty/config.toml");
  const highSystemPath = join(highSystemRoot, "browser-tty/config.toml");
  const userPath = join(userRoot, "browser-tty/config.toml");
  await Promise.all(
    [lowSystemPath, highSystemPath, userPath].map((path) =>
      mkdir(dirname(path), { recursive: true }),
    ),
  );
  await Promise.all([
    atomicWriteFixture(
      lowSystemPath,
      `version = 1
[terminal.font]
size = 16
features = ["liga"]
`,
    ),
    atomicWriteFixture(
      highSystemPath,
      `version = 1
[terminal.font]
size = 17
[appearance.background]
shade = 0.2
`,
    ),
    atomicWriteFixture(
      userPath,
      `version = 1
[terminal.font]
size = 18
[appearance.background]
fps = 7
`,
    ),
    atomicWriteFixture(
      explicitPath,
      `version = 1
[terminal.font]
line_height = 1.9
[appearance.background]
shade = 0.8
`,
    ),
  ]);

  const environment: NodeJS.ProcessEnv = {
    BROWSER_TTY_CONFIG: "",
    BROWSER_TTY_CONFIG_ISOLATED: "0",
    BROWSER_TTY_DATA_DIRS: "[]",
    BROWSER_TTY_SYSTEM_DATA_ROOT: "",
    BROWSER_TTY_BUILTIN_DATA_ROOT: dataRoot,
    HOME: join(precedenceRoot, "home"),
    XDG_CONFIG_DIRS: `${highSystemRoot}:${lowSystemRoot}`,
    XDG_CONFIG_HOME: userRoot,
    XDG_DATA_DIRS: join(precedenceRoot, "missing-system-data"),
    XDG_DATA_HOME: join(precedenceRoot, "missing-user-data"),
  };
  const paths = await runConfigCli(["paths", "--config", explicitPath, "--json"], environment);
  expect(paths).toMatchObject({ code: 0, signal: null, stderr: "" });
  expect(JSON.parse(paths.stdout).configCandidates).toEqual([
    { path: lowSystemPath, origin: "system", required: false },
    { path: highSystemPath, origin: "system", required: false },
    { path: userPath, origin: "user", required: false },
    { path: explicitPath, origin: "explicit", required: true },
  ]);

  const check = await runConfigCli(
    ["check", "--config", explicitPath, "--json"],
    environment,
  );
  expect(check).toMatchObject({ code: 0, signal: null, stderr: "" });
  const checked = JSON.parse(check.stdout);
  expect(checked).toMatchObject({
    valid: true,
    layerCount: 4,
    settings: {
      version: 3,
      terminal: {
        font: {
          preset: "jetbrains-mono-nerd",
          size: 18,
          line_height: 1.9,
          features: ["liga"],
        },
      },
      appearance: {
        default_profile: "default",
        theme: "default",
        background: {
          preset: "solid",
          shade: 0.8,
          fps: 7,
          render_scale: 0.75,
        },
        profiles: {
          default: { label: "Default" },
        },
      },
    },
  });
});

test("command-line data roots shadow duplicate environment bundles", async () => {
  const precedenceRoot = join(stateHome, "asset-precedence");
  const commandLineData = join(precedenceRoot, "command-line-data");
  const commandLineTheme = join(
    commandLineData,
    "themes/default/theme.toml",
  );
  await mkdir(dirname(commandLineTheme), { recursive: true });
  const packagedTheme = await readFile(
    join(dataRoot, "themes/default/theme.toml"),
    "utf8",
  );
  expect(packagedTheme).toContain('foreground = "#d8dee9"');
  await atomicWriteFixture(
    commandLineTheme,
    packagedTheme.replace(
      'foreground = "#d8dee9"',
      'foreground = "#abcdef"',
    ),
  );

  const revisionFor = async (
    dataArguments: readonly string[],
    environmentRoots: readonly string[],
  ): Promise<string> => {
    const result = await runConfigCli(
      [
        "check",
        "--json",
        "--isolated",
        "--config",
        explicitConfig,
        ...dataArguments,
      ],
      {
        BROWSER_TTY_BUILTIN_DATA_ROOT: "",
        BROWSER_TTY_DATA_DIRS: JSON.stringify(environmentRoots),
        BROWSER_TTY_SYSTEM_DATA_ROOT: "",
      },
    );
    expect(result).toMatchObject({ code: 0, signal: null, stderr: "" });
    return (JSON.parse(result.stdout) as { revision: string }).revision;
  };

  const environmentRevision = await revisionFor([], [dataRoot]);
  const commandLineRevision = await revisionFor(
    ["--data-dir", commandLineData, "--data-dir", dataRoot],
    [],
  );
  const combinedRevision = await revisionFor(
    ["--data-dir", commandLineData],
    [dataRoot],
  );

  expect(commandLineRevision).not.toBe(environmentRevision);
  expect(combinedRevision).toBe(commandLineRevision);
});
