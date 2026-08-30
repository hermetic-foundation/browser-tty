import { userInfo } from "node:os";
import { isAbsolute } from "node:path";

export interface PtyLaunchConfig {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

function readArguments(value: string | undefined): string[] {
  if (value === undefined || value.trim() === "") {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error("BROWSER_TTY_ARGS must be a JSON array of strings.");
  }

  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error("BROWSER_TTY_ARGS must be a JSON array of strings.");
  }

  return parsed;
}

interface CommandRuntime {
  platform: NodeJS.Platform;
  accountShell: () => string | undefined;
}

const commandRuntime: CommandRuntime = {
  platform: process.platform,
  accountShell: () => userInfo().shell ?? undefined,
};

export function defaultPtyCommand(
  environment: NodeJS.ProcessEnv,
  runtime: CommandRuntime = commandRuntime,
): string {
  const configuredCommand = environment.BROWSER_TTY_COMMAND?.trim();
  if (configuredCommand) {
    return configuredCommand;
  }

  if (runtime.platform === "win32") {
    return environment.ComSpec?.trim() || "cmd.exe";
  }

  let accountShell: string | undefined;
  try {
    accountShell = runtime.accountShell()?.trim();
  } catch {
    accountShell = undefined;
  }
  if (accountShell && isAbsolute(accountShell)) {
    return accountShell;
  }

  const environmentShell = environment.SHELL?.trim();
  return environmentShell && isAbsolute(environmentShell)
    ? environmentShell
    : "/bin/sh";
}

export function childEnvironment(
  environment: NodeJS.ProcessEnv,
): Record<string, string> {
  return {
    ...Object.fromEntries(
      Object.entries(environment).filter(
        (entry): entry is [string, string] =>
          !entry[0].startsWith("BROWSER_TTY_") &&
          entry[0] !== "COLORTERM" &&
          entry[1] !== undefined,
      ),
    ),
    COLORTERM: "truecolor",
    TERM: "xterm-256color",
  };
}

export function readPtyLaunchConfig(
  environment: NodeJS.ProcessEnv = process.env,
  fallbackCwd: string = process.cwd(),
): PtyLaunchConfig {
  return {
    command: defaultPtyCommand(environment),
    args: readArguments(environment.BROWSER_TTY_ARGS),
    cwd: environment.BROWSER_TTY_CWD?.trim() || fallbackCwd,
    env: childEnvironment(environment),
  };
}
