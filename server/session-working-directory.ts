import { request } from "node:http";
import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  SESSION_CAPABILITY_PATTERN,
  SESSION_ID_PATTERN,
  SESSION_PROTOCOL_VERSION,
} from "../shared/session-protocol.js";
import {
  ensurePrivateSessionDirectory,
  sessionIpcDirectory,
} from "./session-worker-config.js";

const MAX_RESPONSE_BYTES = 16 * 1024;

export async function readSessionWorkingDirectory(
  sessionId: string,
  capability: string,
): Promise<string> {
  if (
    !SESSION_ID_PATTERN.test(sessionId) ||
    !SESSION_CAPABILITY_PATTERN.test(capability)
  ) {
    throw new Error("Source session credentials are invalid.");
  }
  const ipcDirectory = sessionIpcDirectory();
  await ensurePrivateSessionDirectory(ipcDirectory);
  const socketPath = join(ipcDirectory, `${sessionId}.sock`);
  const status = await lstat(socketPath);
  if (!status.isSocket() || status.isSymbolicLink()) {
    throw new Error("Source session is unavailable.");
  }

  const cwd = await new Promise<string>((resolve, reject) => {
    const outgoing = request(
      {
        socketPath,
        path: `/cwd?version=${SESSION_PROTOCOL_VERSION}`,
        method: "GET",
        headers: { Authorization: `Bearer ${capability}` },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) {
            response.destroy(new Error("Working-directory response is too large."));
            return;
          }
          chunks.push(chunk);
        });
        response.once("error", reject);
        response.once("end", () => {
          if (response.statusCode !== 200) {
            reject(new Error("Source session rejected the request."));
            return;
          }
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              cwd?: unknown;
            };
            if (typeof body.cwd !== "string" || !isAbsolute(body.cwd)) {
              throw new Error("Source session returned an invalid directory.");
            }
            resolve(body.cwd);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    outgoing.setTimeout(2_000, () =>
      outgoing.destroy(new Error("Source session did not respond.")),
    );
    outgoing.once("error", reject);
    outgoing.end();
  });
  const directory = await lstat(cwd);
  if (!directory.isDirectory()) {
    throw new Error("Source working directory is unavailable.");
  }
  return cwd;
}
