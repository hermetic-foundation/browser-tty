import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  SESSION_CAPABILITY_PATTERN,
  SESSION_ID_PATTERN,
  SESSION_PROTOCOL_VERSION,
} from "../shared/session-protocol.js";
import type { PtyLaunchConfig } from "./pty-config.js";
import { terminalSize, type TerminalSize } from "./protocol.js";

export interface SessionWorkerConfig {
  readonly version: typeof SESSION_PROTOCOL_VERSION;
  readonly sessionId: string;
  readonly capability: string;
  readonly directory: string;
  readonly socketPath: string;
  readonly launch: PtyLaunchConfig;
  readonly size: TerminalSize;
}

export function sessionIpcDirectory(environment: NodeJS.ProcessEnv = process.env): string {
  return (
    environment.BROWSER_TTY_IPC_DIR ??
    join(
      process.platform === "linux" ? "/tmp" : tmpdir(),
      `browser-tty-ipc-${process.getuid?.() ?? "user"}`,
    )
  );
}

function privatePath(status: Awaited<ReturnType<typeof lstat>>): boolean {
  return (
    !status.isSymbolicLink() &&
    status.uid === process.getuid?.() &&
    (Number(status.mode) & 0o077) === 0
  );
}

export async function ensurePrivateSessionDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const status = await lstat(path);
  if (!status.isDirectory() || !privatePath(status)) {
    throw new Error("Session worker IPC path is not a private directory.");
  }
  await chmod(path, 0o700);
}

export async function createSessionWorkerConfig(
  runtimeDirectory: string,
  launch: PtyLaunchConfig,
  size: TerminalSize,
): Promise<{ readonly config: SessionWorkerConfig; readonly path: string }> {
  await ensurePrivateSessionDirectory(runtimeDirectory);
  const sessionsDirectory = join(runtimeDirectory, "sessions");
  await mkdir(sessionsDirectory, { recursive: true, mode: 0o700 });
  await chmod(sessionsDirectory, 0o700);
  const sessionId = randomBytes(16).toString("hex");
  const directory = join(sessionsDirectory, sessionId);
  await mkdir(directory, { mode: 0o700 });
  const ipcDirectory = sessionIpcDirectory();
  await ensurePrivateSessionDirectory(ipcDirectory);
  const capability = randomBytes(32).toString("base64url");
  const config: SessionWorkerConfig = {
    version: SESSION_PROTOCOL_VERSION,
    sessionId,
    capability,
    directory,
    socketPath: join(ipcDirectory, `${sessionId}.sock`),
    launch,
    size,
  };
  const path = join(directory, "worker-config.json");
  const temporary = join(directory, `.config-${process.pid}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(config)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
  return { config, path };
}

export async function readSessionWorkerConfig(
  path: string,
): Promise<SessionWorkerConfig> {
  const status = await lstat(path);
  if (!status.isFile() || !privatePath(status) || status.size > 1024 * 1024) {
    throw new Error("Session worker configuration is not a private regular file.");
  }
  const value = JSON.parse(await readFile(path, "utf8")) as Partial<SessionWorkerConfig>;
  const size = terminalSize(value.size?.cols, value.size?.rows);
  if (
    value.version !== SESSION_PROTOCOL_VERSION ||
    typeof value.sessionId !== "string" ||
    !SESSION_ID_PATTERN.test(value.sessionId) ||
    typeof value.capability !== "string" ||
    !SESSION_CAPABILITY_PATTERN.test(value.capability) ||
    typeof value.directory !== "string" ||
    dirname(path) !== value.directory ||
    typeof value.socketPath !== "string" ||
    value.socketPath !== join(dirname(value.socketPath), `${value.sessionId}.sock`) ||
    typeof value.launch?.command !== "string" ||
    !Array.isArray(value.launch.args) ||
    !value.launch.args.every((argument) => typeof argument === "string") ||
    typeof value.launch.cwd !== "string" ||
    typeof value.launch.env !== "object" ||
    value.launch.env === null ||
    !Object.values(value.launch.env).every((entry) => typeof entry === "string") ||
    size === null
  ) {
    throw new Error("Session worker configuration is invalid.");
  }
  const directoryStatus = await lstat(value.directory);
  if (!directoryStatus.isDirectory() || !privatePath(directoryStatus)) {
    throw new Error("Session worker directory is not private.");
  }
  const ipcStatus = await lstat(dirname(value.socketPath));
  if (!ipcStatus.isDirectory() || !privatePath(ipcStatus)) {
    throw new Error("Session worker IPC directory is not private.");
  }
  await rm(path, { force: true });
  return { ...(value as SessionWorkerConfig), size };
}
