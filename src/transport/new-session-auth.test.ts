import { describe, expect, it, vi } from "vitest";
import { NEW_SESSION_TICKET_FRAGMENT_KEY } from "../../shared/new-session-ticket.js";
import {
  TERMINAL_LAUNCH_STORAGE_KEY,
  TERMINAL_TOKEN_STORAGE_KEY,
} from "./terminal-socket.js";
import {
  copyNewSessionAddress,
  openNewSessionTab,
  redeemNewSessionTicket,
} from "./new-session-auth.js";

const ticket = Buffer.alloc(32, 7).toString("base64url");
const launchToken = Buffer.alloc(32, 8).toString("base64url");
const source = {
  sessionId: "a".repeat(32),
  sessionCapability: "A".repeat(43),
};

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
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    values,
  };
}

describe("new-session browser authentication", () => {
  it("redeems one exact ticket fragment into tab-scoped storage", async () => {
    const values = storage();
    const history = { state: null, replaceState: vi.fn() };
    let requestInit: RequestInit | undefined;
    const request = async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestInit = init;
      return new Response(JSON.stringify({ token: "t".repeat(43), launchToken }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    await expect(
      redeemNewSessionTicket(
        location(`#${NEW_SESSION_TICKET_FRAGMENT_KEY}=${ticket}`),
        values,
        history,
        request,
      ),
    ).resolves.toBe(true);
    expect(values.values.get(TERMINAL_TOKEN_STORAGE_KEY)).toBe("t".repeat(43));
    expect(values.values.get(TERMINAL_LAUNCH_STORAGE_KEY)).toBe(launchToken);
    expect(history.replaceState).toHaveBeenCalledWith(null, "", "/");
    expect(JSON.parse(String(requestInit?.body))).toEqual({ ticket });
  });

  it("rejects ambiguous fragments before contacting the gateway", async () => {
    const request = vi.fn<typeof fetch>();
    await expect(
      redeemNewSessionTicket(
        location(`#${NEW_SESSION_TICKET_FRAGMENT_KEY}=${ticket}&extra=1`),
        storage(),
        { state: null, replaceState: vi.fn() },
        request,
      ),
    ).rejects.toThrow("invalid");
    expect(request).not.toHaveBeenCalled();
  });

  it("copies a short-lived ticket URL without the gateway bearer token", async () => {
    const clipboard = { writeText: vi.fn(async () => undefined) };
    let requestInit: RequestInit | undefined;
    const request = async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestInit = init;
      return new Response(
        JSON.stringify({ ticket, expiresAt: Date.now() + 30_000 }),
        {
          status: 201,
          headers: { "Content-Type": "application/json" },
        },
      );
    };
    const address = await copyNewSessionAddress(
      location(),
      storage({ [TERMINAL_TOKEN_STORAGE_KEY]: "s".repeat(43) }),
      clipboard,
      source,
      request,
    );

    expect(new URL(address).hostname).toMatch(/^browser-tty-[a-f0-9]{32}\.localhost$/);
    expect(new URL(address).hash).toBe(`#${NEW_SESSION_TICKET_FRAGMENT_KEY}=${ticket}`);
    expect(address).not.toContain("s".repeat(43));
    expect(clipboard.writeText).toHaveBeenCalledWith(address);
    expect(requestInit?.headers).toEqual({
      Authorization: `Bearer ${"s".repeat(43)}`,
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(requestInit?.body))).toEqual(source);
  });

  it("opens a blank tab synchronously before issuing its one-time address", async () => {
    let releaseResponse: ((response: Response) => void) | undefined;
    const request = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          releaseResponse = resolve;
        }),
    );
    const tab = {
      close: vi.fn(),
      location: { replace: vi.fn() },
      opener: { source: true } as unknown,
    };
    const openTab = vi.fn(() => tab);

    const pending = openNewSessionTab(
      location(),
      storage({ [TERMINAL_TOKEN_STORAGE_KEY]: "s".repeat(43) }),
      source,
      openTab,
      request,
    );
    expect(openTab).toHaveBeenCalledOnce();
    expect(tab.opener).toBeNull();
    expect(tab.location.replace).not.toHaveBeenCalled();

    releaseResponse?.(
      new Response(JSON.stringify({ ticket, expiresAt: Date.now() + 30_000 }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const address = await pending;
    expect(tab.location.replace).toHaveBeenCalledWith(address);
    expect(address).not.toContain("s".repeat(43));
    expect(tab.close).not.toHaveBeenCalled();
  });

  it("does not issue a ticket when the browser blocks the new tab", async () => {
    const request = vi.fn<typeof fetch>();
    await expect(
      openNewSessionTab(
        location(),
        storage({ [TERMINAL_TOKEN_STORAGE_KEY]: "s".repeat(43) }),
        source,
        () => null,
        request,
      ),
    ).rejects.toThrow("blocked");
    expect(request).not.toHaveBeenCalled();
  });
});
