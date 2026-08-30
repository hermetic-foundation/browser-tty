import {
  REMOTE_LAUNCH_CAPABILITY_PATTERN,
  REMOTE_LAUNCH_TICKET_FRAGMENT_KEY,
  REMOTE_LAUNCH_TICKET_PATTERN,
  REMOTE_LAUNCH_TICKET_REDEEM_PATH,
} from "../../shared/remote-access.js";
import {
  TERMINAL_LAUNCH_STORAGE_KEY,
  TERMINAL_REMOTE_LAUNCH_STORAGE_KEY,
  TERMINAL_TOKEN_STORAGE_KEY,
} from "./terminal-socket.js";

type RemoteAuthLocation = Pick<
  Location,
  "hash" | "origin" | "pathname" | "search"
>;
type RemoteAuthStorage = Pick<Storage, "removeItem" | "setItem">;
type RemoteAuthHistory = Pick<History, "replaceState" | "state">;
type RemoteAuthFetch = typeof fetch;

function clearFragment(
  location: RemoteAuthLocation,
  history: RemoteAuthHistory,
): void {
  history.replaceState(
    history.state,
    "",
    `${location.pathname}${location.search}`,
  );
}

function ticketFromFragment(hash: string): string | undefined {
  const fragment = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  if (
    Array.from(fragment.keys()).length !== 1 ||
    fragment.getAll(REMOTE_LAUNCH_TICKET_FRAGMENT_KEY).length !== 1
  ) {
    return undefined;
  }
  const ticket = fragment.get(REMOTE_LAUNCH_TICKET_FRAGMENT_KEY);
  return ticket !== null && REMOTE_LAUNCH_TICKET_PATTERN.test(ticket)
    ? ticket
    : undefined;
}

function clearIncompatibleCredentials(storage: RemoteAuthStorage): void {
  for (const key of [
    TERMINAL_TOKEN_STORAGE_KEY,
    TERMINAL_LAUNCH_STORAGE_KEY,
    TERMINAL_REMOTE_LAUNCH_STORAGE_KEY,
  ]) {
    try {
      storage.removeItem(key);
    } catch {
      // TerminalSocket also suppresses the gateway bearer whenever a valid
      // remote launch capability is present, even in restricted storage.
    }
  }
}

/**
 * Redeem a ticket delivered by the SSH helper. The fragment is removed before
 * network I/O, and the response is intentionally incapable of carrying the
 * gateway-wide bearer accepted by the ordinary local flow.
 */
export async function redeemRemoteLaunchTicket(
  location: RemoteAuthLocation,
  storage: RemoteAuthStorage,
  history: RemoteAuthHistory,
  request: RemoteAuthFetch = fetch,
): Promise<boolean> {
  const originalHash = location.hash;
  const fragment = new URLSearchParams(
    originalHash.startsWith("#") ? originalHash.slice(1) : originalHash,
  );
  if (!fragment.has(REMOTE_LAUNCH_TICKET_FRAGMENT_KEY)) return false;

  const ticket = ticketFromFragment(originalHash);
  clearIncompatibleCredentials(storage);
  try {
    clearFragment(location, history);
  } catch {
    // Redemption remains single-use if an embedded browser blocks History.
  }
  if (ticket === undefined) {
    throw new Error("The remote browser-tty address is invalid.");
  }

  const response = await request(
    `${location.origin}${REMOTE_LAUNCH_TICKET_REDEEM_PATH}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket }),
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
    },
  );
  if (!response.ok) {
    throw new Error("The remote browser-tty address has expired or was already used.");
  }
  const body = (await response.json()) as Record<string, unknown>;
  if (
    Object.keys(body).length !== 2 ||
    typeof body.launchToken !== "string" ||
    !REMOTE_LAUNCH_CAPABILITY_PATTERN.test(body.launchToken) ||
    !Number.isSafeInteger(body.expiresAt)
  ) {
    throw new Error("The gateway returned an invalid remote-launch capability.");
  }
  storage.setItem(TERMINAL_REMOTE_LAUNCH_STORAGE_KEY, body.launchToken);
  return true;
}
