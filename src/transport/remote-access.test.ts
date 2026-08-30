import { describe, expect, it, vi } from "vitest";
import {
  REMOTE_LAUNCH_TICKET_FRAGMENT_KEY,
  REMOTE_LAUNCH_TICKET_REDEEM_PATH,
} from "../../shared/remote-access.js";
import {
  TERMINAL_LAUNCH_STORAGE_KEY,
  TERMINAL_REMOTE_LAUNCH_STORAGE_KEY,
  TERMINAL_TOKEN_STORAGE_KEY,
} from "./terminal-socket.js";
import { redeemRemoteLaunchTicket } from "./remote-access.js";

const ticket = Buffer.alloc(32, 7).toString("base64url");
const launchToken = Buffer.alloc(32, 8).toString("base64url");

function location(hash = "") {
  return {
    hash,
    origin: "http://127.0.0.1:49152",
    pathname: "/",
    search: "",
  };
}

function storage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => values.set(key, value),
    values,
  };
}

describe("SSH remote browser authentication", () => {
  it("clears the fragment and gateway credentials before one-use redemption", async () => {
    const values = storage({
      [TERMINAL_TOKEN_STORAGE_KEY]: "stale-gateway-token",
      [TERMINAL_LAUNCH_STORAGE_KEY]: "L".repeat(43),
    });
    const events: string[] = [];
    const history = {
      state: null,
      replaceState: vi.fn(() => events.push("fragment-cleared")),
    };
    let requestInit: RequestInit | undefined;
    const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      events.push("requested");
      expect(String(input)).toBe(
        `${location().origin}${REMOTE_LAUNCH_TICKET_REDEEM_PATH}`,
      );
      requestInit = init;
      return new Response(JSON.stringify({ launchToken, expiresAt: 31_000 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    await expect(redeemRemoteLaunchTicket(
      location(`#${REMOTE_LAUNCH_TICKET_FRAGMENT_KEY}=${ticket}`),
      values,
      history,
      request,
    )).resolves.toBe(true);
    expect(events).toEqual(["fragment-cleared", "requested"]);
    expect(history.replaceState).toHaveBeenCalledWith(null, "", "/");
    expect(requestInit?.credentials).toBe("same-origin");
    expect(JSON.parse(String(requestInit?.body))).toEqual({ ticket });
    expect(values.values.get(TERMINAL_REMOTE_LAUNCH_STORAGE_KEY)).toBe(
      launchToken,
    );
    expect(values.values.has(TERMINAL_TOKEN_STORAGE_KEY)).toBe(false);
    expect(values.values.has(TERMINAL_LAUNCH_STORAGE_KEY)).toBe(false);
  });

  it("rejects a response that attempts to include the gateway bearer", async () => {
    const values = storage();
    await expect(redeemRemoteLaunchTicket(
      location(`#${REMOTE_LAUNCH_TICKET_FRAGMENT_KEY}=${ticket}`),
      values,
      { state: null, replaceState: vi.fn() },
      async () => new Response(JSON.stringify({
        launchToken,
        expiresAt: 31_000,
        token: "gateway-token-must-not-be-accepted",
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    )).rejects.toThrow("invalid remote-launch");
    expect(values.values.has(TERMINAL_TOKEN_STORAGE_KEY)).toBe(false);
    expect(values.values.has(TERMINAL_REMOTE_LAUNCH_STORAGE_KEY)).toBe(false);
  });

  it("rejects ambiguous remote fragments without contacting the gateway", async () => {
    const request = vi.fn<typeof fetch>();
    const values = storage({ [TERMINAL_TOKEN_STORAGE_KEY]: "stale" });
    await expect(redeemRemoteLaunchTicket(
      location(
        `#${REMOTE_LAUNCH_TICKET_FRAGMENT_KEY}=${ticket}&extra=1`,
      ),
      values,
      { state: null, replaceState: vi.fn() },
      request,
    )).rejects.toThrow("invalid");
    expect(request).not.toHaveBeenCalled();
    expect(values.values.has(TERMINAL_TOKEN_STORAGE_KEY)).toBe(false);
  });

  it("leaves the ordinary local authentication flow untouched", async () => {
    const request = vi.fn<typeof fetch>();
    const values = storage({ [TERMINAL_TOKEN_STORAGE_KEY]: "local-token" });
    await expect(redeemRemoteLaunchTicket(
      location("#token=local-token"),
      values,
      { state: null, replaceState: vi.fn() },
      request,
    )).resolves.toBe(false);
    expect(values.values.get(TERMINAL_TOKEN_STORAGE_KEY)).toBe("local-token");
    expect(request).not.toHaveBeenCalled();
  });
});
