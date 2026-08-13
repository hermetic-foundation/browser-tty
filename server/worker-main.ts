import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionWorker } from "./session-worker.js";
import { readSessionWorkerConfig } from "./session-worker-config.js";

export async function runSessionWorker(configPath: string): Promise<void> {
  const config = await readSessionWorkerConfig(configPath);
  process.env.BROWSER_TTY_RUNTIME_DIR = config.directory;
  const worker = new SessionWorker(config);
  await worker.start();
  const terminate = () => void worker.terminate();
  process.once("SIGINT", terminate);
  process.once("SIGTERM", terminate);
  await worker.wait();
  process.off("SIGINT", terminate);
  process.off("SIGTERM", terminate);
}

if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  const configPath = process.argv[2];
  if (!configPath) throw new Error("Session worker configuration path is required.");
  void runSessionWorker(configPath).catch((error: unknown) => {
    process.stderr.write(
      `browser-tty-worker: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
