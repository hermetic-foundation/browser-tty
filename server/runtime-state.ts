import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join } from "node:path";

export const ENDPOINT_FILE_NAME = "endpoint.json";
const LOCK_DIRECTORY_NAME = "service.lock";

export interface EndpointState {
  readonly version: 1;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly pid: number;
  readonly nonce: string;
  readonly token: string;
}

export interface RuntimeState {
  readonly directory: string;
  readonly endpointPath: string;
  readonly nonce: string;
  readonly token: string;
  publish(port: number): Promise<EndpointState>;
  close(): Promise<void>;
}

export class RuntimeStateError extends Error {
  override readonly name = "RuntimeStateError";
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function parseEndpointState(value: unknown): EndpointState | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const state = value as Partial<EndpointState>;
  if (
    state.version !== 1 ||
    state.host !== "127.0.0.1" ||
    !Number.isInteger(state.port) ||
    (state.port ?? 0) < 1 ||
    (state.port ?? 0) > 65_535 ||
    !Number.isInteger(state.pid) ||
    (state.pid ?? 0) < 1 ||
    typeof state.nonce !== "string" ||
    !/^[a-f0-9]{32}$/.test(state.nonce) ||
    typeof state.token !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(state.token)
  ) {
    return undefined;
  }
  return state as EndpointState;
}

async function readExistingPid(
  lockPath: string,
  endpointPath: string,
): Promise<number | undefined> {
  try {
    const lockPid = Number.parseInt(await readFile(join(lockPath, "pid"), "utf8"), 10);
    if (Number.isInteger(lockPid) && lockPid > 0) return lockPid;
  } catch {
    // Older or interrupted state may not have a lock owner file.
  }
  try {
    const parsed = parseEndpointState(
      JSON.parse(await readFile(endpointPath, "utf8")) as unknown,
    );
    return parsed?.pid;
  } catch {
    return undefined;
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const status = await lstat(directory);
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new RuntimeStateError("The browser-tty runtime path is not a directory.");
  }
  if (status.uid !== process.getuid?.()) {
    throw new RuntimeStateError("The browser-tty runtime directory has the wrong owner.");
  }
  await chmod(directory, 0o700);
}

async function acquireLock(directory: string, endpointPath: string): Promise<string> {
  const lockPath = join(directory, LOCK_DIRECTORY_NAME);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      await writePrivateFile(join(lockPath, "pid"), `${process.pid}\n`);
      return lockPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existingPid = await readExistingPid(lockPath, endpointPath);
      if (existingPid !== undefined && processExists(existingPid)) {
        throw new RuntimeStateError(
          `browser-tty is already running with PID ${existingPid}.`,
        );
      }

      const stalePath = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString("hex")}`;
      try {
        await rename(lockPath, stalePath);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw renameError;
      }
      await rm(stalePath, { recursive: true, force: true });
      await rm(endpointPath, { force: true });
    }
  }
  throw new RuntimeStateError("Unable to acquire the browser-tty runtime lock.");
}

async function writePrivateFile(path: string, contents: string): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export interface RuntimeStateSecrets {
  readonly nonce: string;
  readonly token: string;
}

export async function createRuntimeState(
  directory: string,
  secrets?: RuntimeStateSecrets,
): Promise<RuntimeState> {
  if (!directory) {
    throw new RuntimeStateError("BROWSER_TTY_RUNTIME_DIR must not be empty.");
  }
  if (
    secrets !== undefined &&
    (!/^[a-f0-9]{32}$/.test(secrets.nonce) ||
      !/^[A-Za-z0-9_-]{43}$/.test(secrets.token))
  ) {
    throw new RuntimeStateError("Preserved runtime credentials are invalid.");
  }
  await ensurePrivateDirectory(directory);
  const endpointPath = join(directory, ENDPOINT_FILE_NAME);
  const lockPath = await acquireLock(directory, endpointPath);
  const nonce = secrets?.nonce ?? randomBytes(16).toString("hex");
  const token = secrets?.token ?? randomBytes(32).toString("base64url");
  let published = false;
  let closed = false;
  let publishOperation: Promise<EndpointState> | undefined;
  let closeOperation: Promise<void> | undefined;

  return {
    directory,
    endpointPath,
    nonce,
    token,
    async publish(port) {
      if (closed || published || !Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new RuntimeStateError("The runtime endpoint cannot be published.");
      }
      published = true;
      const state: EndpointState = {
        version: 1,
        host: "127.0.0.1",
        port,
        pid: process.pid,
        nonce,
        token,
      };
      const temporaryPath = join(
        dirname(endpointPath),
        `.endpoint-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
      );
      const operation = (async () => {
        try {
          await writePrivateFile(temporaryPath, `${JSON.stringify(state)}\n`);
          await chmod(temporaryPath, 0o600);
          await rename(temporaryPath, endpointPath);
          return state;
        } catch (error) {
          try {
            await rm(temporaryPath, { force: true });
          } catch {
            // Preserve the publication error when best-effort cleanup also fails.
          }
          throw error;
        }
      })();
      publishOperation = operation;
      try {
        return await operation;
      } finally {
        if (publishOperation === operation) publishOperation = undefined;
      }
    },
    async close() {
      if (closeOperation !== undefined) return closeOperation;
      closed = true;
      closeOperation = (async () => {
        try {
          await publishOperation;
        } catch {
          // Publication failure must not prevent releasing runtime ownership.
        }
        await rm(endpointPath, { force: true });
        await rm(lockPath, { recursive: true, force: true });
      })();
      return closeOperation;
    },
  };
}
