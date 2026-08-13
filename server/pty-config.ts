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

function defaultCommand(environment: NodeJS.ProcessEnv): string {
  const configuredCommand = environment.BROWSER_TTY_COMMAND?.trim();
  if (configuredCommand) {
    return configuredCommand;
  }

  if (process.platform === "win32") {
    return environment.ComSpec?.trim() || "cmd.exe";
  }

  return environment.SHELL?.trim() || "/bin/sh";
}

export function childEnvironment(
  environment: NodeJS.ProcessEnv,
): Record<string, string> {
  const sanitized = Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] =>
        !entry[0].startsWith("BROWSER_TTY_") &&
        entry[0] !== "COLORTERM" &&
        entry[1] !== undefined,
    ),
  );

  return {
    ...sanitized,
    COLORTERM: "truecolor",
    TERM: "xterm-256color",
  };
}

export function readPtyLaunchConfig(
  environment: NodeJS.ProcessEnv = process.env,
  fallbackCwd: string = process.cwd(),
): PtyLaunchConfig {
  return {
    command: defaultCommand(environment),
    args: readArguments(environment.BROWSER_TTY_ARGS),
    cwd: environment.BROWSER_TTY_CWD?.trim() || fallbackCwd,
    env: childEnvironment(environment),
  };
}
