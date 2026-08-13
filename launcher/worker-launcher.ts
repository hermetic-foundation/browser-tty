import { execFile } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SESSION_ID_PATTERN } from "../shared/session-protocol.js";

const execFileAsync = promisify(execFile);

export async function launchSessionWorker(configPath: string): Promise<void> {
  const sessionId = basename(dirname(configPath));
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("Session worker path does not contain a valid session ID.");
  }
  const systemdRun = process.env.BROWSER_TTY_SYSTEMD_RUN ?? "systemd-run";
  const systemctl = process.env.BROWSER_TTY_SYSTEMCTL ?? "systemctl";
  const worker = process.env.BROWSER_TTY_WORKER_COMMAND ?? "browser-tty-worker";
  await execFileAsync(systemctl, ["--user", "start", "browser-tty-sessions.target"]);
  await execFileAsync(systemdRun, [
    "--user",
    "--quiet",
    "--collect",
    `--unit=browser-tty-session-${sessionId}.service`,
    "--property=PartOf=browser-tty-sessions.target",
    "--property=UMask=0077",
    "--property=TimeoutStopSec=2s",
    worker,
    configPath,
  ]);
}

if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  const configPath = process.argv[2];
  if (!configPath) throw new Error("Session worker configuration path is required.");
  void launchSessionWorker(configPath).catch((error: unknown) => {
    process.stderr.write(
      `browser-tty-worker-launch: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
