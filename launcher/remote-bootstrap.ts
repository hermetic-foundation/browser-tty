import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REMOTE_LAUNCH_TICKET_FRAGMENT_KEY } from "../shared/remote-access.js";

export const REMOTE_BOOTSTRAP_FILENAME = "launch.html";

function validRemoteBrowserUrl(value: string): boolean {
  const match = new RegExp(
    `^http://(?:127\\.0\\.0\\.1|browser-tty-[a-f0-9]{32}\\.localhost):([1-9][0-9]{0,4})/#${REMOTE_LAUNCH_TICKET_FRAGMENT_KEY}=([A-Za-z0-9_-]{43})$`,
  ).exec(value);
  if (match === null) return false;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

export function remoteBootstrapHtml(targetUrl: string): string {
  if (!validRemoteBrowserUrl(targetUrl)) {
    throw new Error("The remote browser launch URL is invalid.");
  }
  const serializedTarget = JSON.stringify(targetUrl)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return [
    "<!doctype html>",
    '<meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'">',
    '<meta name="referrer" content="no-referrer">',
    "<title>Opening browser-tty</title>",
    `<script>location.replace(${serializedTarget});</script>`,
    "",
  ].join("\n");
}

export async function writeRemoteBootstrap(
  directory: string,
  targetUrl: string,
): Promise<string> {
  const path = join(directory, REMOTE_BOOTSTRAP_FILENAME);
  await writeFile(path, remoteBootstrapHtml(targetUrl), {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  // An unusually restrictive umask may narrow the creation mode. Set the
  // intended owner-only mode explicitly while the parent directory is private.
  await chmod(path, 0o600);
  return pathToFileURL(path).href;
}
