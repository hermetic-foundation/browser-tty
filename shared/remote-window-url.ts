import { createHash } from "node:crypto";

/** Derive the same isolated origin at ticket minting and SSH launch time,
 * retaining exact origin binding without publishing the ticket in the host. */
export function remoteWindowUrl(origin: string, ticket: string): string {
  const url = new URL(origin);
  const id = createHash("sha256").update(ticket).digest("hex").slice(0, 32);
  url.hostname = `browser-tty-${id}.localhost`;
  url.hash = `remote-launch-ticket=${encodeURIComponent(ticket)}`;
  return url.href;
}
