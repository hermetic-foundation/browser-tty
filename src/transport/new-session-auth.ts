import { windowUrl } from "../../shared/window-url.js";
import {
  NEW_SESSION_TICKET_FRAGMENT_KEY,
  NEW_SESSION_TICKET_ISSUE_PATH,
  NEW_SESSION_TICKET_PATTERN,
  NEW_SESSION_TICKET_REDEEM_PATH,
  NEW_SESSION_LAUNCH_PATTERN,
} from "../../shared/new-session-ticket.js";
import {
  TERMINAL_TOKEN_STORAGE_KEY,
  TERMINAL_LAUNCH_STORAGE_KEY,
  isValidTerminalToken,
} from "./terminal-socket.js";

type AuthLocation = Pick<Location, "hash" | "origin" | "pathname" | "search">;
type AuthStorage = Pick<Storage, "getItem" | "setItem">;
type AuthHistory = Pick<History, "replaceState" | "state">;
type AuthClipboard = Pick<Clipboard, "writeText">;
type AuthFetch = typeof fetch;
type NewSessionTab = Pick<Window, "close" | "opener"> & {
  readonly location: Pick<Location, "replace">;
};
type OpenNewSessionTab = () => NewSessionTab | null;
export interface NewSessionSource {
  readonly sessionId: string;
  readonly sessionCapability: string;
}

function clearFragment(location: AuthLocation, history: AuthHistory): void {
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
    fragment.getAll(NEW_SESSION_TICKET_FRAGMENT_KEY).length !== 1
  ) {
    return undefined;
  }
  const ticket = fragment.get(NEW_SESSION_TICKET_FRAGMENT_KEY);
  return ticket !== null && NEW_SESSION_TICKET_PATTERN.test(ticket)
    ? ticket
    : undefined;
}

export async function redeemNewSessionTicket(
  location: AuthLocation,
  storage: AuthStorage,
  history: AuthHistory,
  request: AuthFetch = fetch,
): Promise<boolean> {
  const originalHash = location.hash;
  const fragment = new URLSearchParams(
    originalHash.startsWith("#") ? originalHash.slice(1) : originalHash,
  );
  if (!fragment.has(NEW_SESSION_TICKET_FRAGMENT_KEY)) return false;

  const ticket = ticketFromFragment(originalHash);

  try {
    clearFragment(location, history);
  } catch {
    // Redemption can remain safe even if an embedded browser blocks history.
  }
  if (ticket === undefined) throw new Error("The new-session address is invalid.");

  const response = await request(
    `${location.origin}${NEW_SESSION_TICKET_REDEEM_PATH}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    },
  );
  if (!response.ok) {
    throw new Error("The new-session address has expired or was already used.");
  }
  const body = (await response.json()) as {
    token?: unknown;
    launchToken?: unknown;
  };
  if (
    typeof body.token !== "string" ||
    !isValidTerminalToken(body.token) ||
    typeof body.launchToken !== "string" ||
    !NEW_SESSION_LAUNCH_PATTERN.test(body.launchToken)
  ) {
    throw new Error("The gateway returned invalid new-session credentials.");
  }
  storage.setItem(TERMINAL_TOKEN_STORAGE_KEY, body.token);
  storage.setItem(TERMINAL_LAUNCH_STORAGE_KEY, body.launchToken);
  return true;
}

export async function createNewSessionAddress(
  location: AuthLocation,
  storage: AuthStorage,
  source: NewSessionSource,
  request: AuthFetch = fetch,
): Promise<string> {
  const token = storage.getItem(TERMINAL_TOKEN_STORAGE_KEY);
  if (!isValidTerminalToken(token)) {
    throw new Error("Gateway authentication is unavailable in this tab.");
  }
  const response = await request(`${location.origin}${NEW_SESSION_TICKET_ISSUE_PATH}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(source),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
  });
  if (!response.ok) throw new Error("Unable to create a new-session address.");
  const body = (await response.json()) as {
    ticket?: unknown;
    expiresAt?: unknown;
  };
  if (
    typeof body.ticket !== "string" ||
    !NEW_SESSION_TICKET_PATTERN.test(body.ticket) ||
    !Number.isSafeInteger(body.expiresAt)
  ) {
    throw new Error("The gateway returned an invalid new-session address.");
  }

  const fragment = new URLSearchParams({
    [NEW_SESSION_TICKET_FRAGMENT_KEY]: body.ticket,
  });
  const address =
    `${location.origin}${location.pathname}${location.search}` +
    `#${fragment.toString()}`;
  return windowUrl(address);
}

export async function copyNewSessionAddress(
  location: AuthLocation,
  storage: AuthStorage,
  clipboard: AuthClipboard,
  source: NewSessionSource,
  request: AuthFetch = fetch,
): Promise<string> {
  const address = await createNewSessionAddress(location, storage, source, request);
  await clipboard.writeText(address);
  return address;
}

export async function openNewSessionTab(
  location: AuthLocation,
  storage: AuthStorage,
  source: NewSessionSource,
  openTab: OpenNewSessionTab = () => window.open("about:blank", "_blank"),
  request: AuthFetch = fetch,
): Promise<string> {
  // Open synchronously while the menu click still carries transient user
  // activation. Waiting for the ticket first would trigger popup blockers.
  const tab = openTab();
  if (tab === null) throw new Error("The browser blocked the new session tab.");
  tab.opener = null;
  try {
    const address = await createNewSessionAddress(location, storage, source, request);
    tab.location.replace(address);
    return address;
  } catch (error) {
    tab.close();
    throw error;
  }
}
