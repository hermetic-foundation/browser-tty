import type { IncomingHttpHeaders } from "node:http";

function singleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function isTerminalUpgradePath(
  requestUrl: string | undefined,
  hostHeader: string | string[] | undefined,
): boolean {
  const host = singleHeader(hostHeader);
  if (!requestUrl || !host) {
    return false;
  }

  try {
    return new URL(requestUrl, `http://${host}`).pathname === "/terminal";
  } catch {
    return false;
  }
}

export function hasSameOrigin(headers: IncomingHttpHeaders): boolean {
  const host = singleHeader(headers.host)?.toLowerCase();
  const originHeader = singleHeader(headers.origin);
  if (!host || !originHeader) {
    return false;
  }

  try {
    const origin = new URL(originHeader);
    return (
      (origin.protocol === "http:" || origin.protocol === "https:") &&
      origin.host.toLowerCase() === host
    );
  } catch {
    return false;
  }
}
