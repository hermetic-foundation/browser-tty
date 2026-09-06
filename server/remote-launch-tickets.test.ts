import { describe, expect, it } from "vitest";
import { RemoteLaunchTicketStore } from "./remote-launch-tickets.js";
import { remoteWindowUrl } from "../shared/remote-window-url.js";

function secret(index: number): string {
  return Buffer.alloc(32, index).toString("base64url");
}

describe("remote-launch tickets", () => {
  it("binds isolated SSH tickets and capabilities to their exact window origin", () => {
    const store = new RemoteLaunchTicketStore();
    const base = "http://127.0.0.1:49152";
    const first = store.issue(base, true);
    const second = store.issue(base, true);
    const origin = new URL(remoteWindowUrl(base, first.ticket)).origin;
    const otherOrigin = new URL(remoteWindowUrl(base, second.ticket)).origin;
    expect(origin).not.toBe(otherOrigin);
    expect(store.redeem(second.ticket, origin)).toBeUndefined();
    const capability = store.redeem(first.ticket, origin);
    expect(capability).toBeDefined();
    expect(store.consumeLaunch(capability?.launchToken, origin)).toBe(true);
    expect(store.consumeLaunch(capability?.launchToken, origin)).toBe(false);
  });
  it("binds both one-use stages to one exact origin", () => {
    let now = 1_000;
    let next = 1;
    const store = new RemoteLaunchTicketStore({
      now: () => now,
      randomSecret: () => secret(next++),
    });
    const issued = store.issue("http://127.0.0.1:49152");
    expect(issued).toEqual({ ticket: secret(1), expiresAt: 31_000 });

    expect(
      store.redeem(issued.ticket, "http://127.0.0.1:49153"),
    ).toBeUndefined();
    expect(
      store.redeem(issued.ticket, "http://127.0.0.1:49152"),
    ).toBeUndefined();

    const second = store.issue("http://127.0.0.1:49152");
    now = 2_000;
    const launch = store.redeem(second.ticket, "http://127.0.0.1:49152");
    expect(launch).toEqual({ launchToken: secret(3), expiresAt: 32_000 });
    expect(
      store.consumeLaunch(launch?.launchToken, "http://127.0.0.1:49153"),
    ).toBe(false);
    expect(
      store.consumeLaunch(launch?.launchToken, "http://127.0.0.1:49152"),
    ).toBe(false);

    const third = store.issue("http://127.0.0.1:49152");
    const accepted = store.redeem(third.ticket, "http://127.0.0.1:49152");
    expect(
      store.consumeLaunch(accepted?.launchToken, "http://127.0.0.1:49152"),
    ).toBe(true);
    expect(
      store.consumeLaunch(accepted?.launchToken, "http://127.0.0.1:49152"),
    ).toBe(false);
  });

  it("expires and evicts remote capabilities", () => {
    let now = 5_000;
    let next = 1;
    const store = new RemoteLaunchTicketStore({
      maxSecrets: 2,
      now: () => now,
      randomSecret: () => secret(next++),
      ttlMs: 10,
    });
    const first = store.issue("http://127.0.0.1:40001");
    const second = store.issue("http://127.0.0.1:40001");
    const third = store.issue("http://127.0.0.1:40001");
    expect(store.size).toBe(2);
    expect(store.redeem(first.ticket, "http://127.0.0.1:40001")).toBeUndefined();
    expect(store.redeem(second.ticket, "http://127.0.0.1:40001")).toBeDefined();
    now += 10;
    expect(store.redeem(third.ticket, "http://127.0.0.1:40001")).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("rejects noncanonical origins", () => {
    const store = new RemoteLaunchTicketStore();
    expect(() => store.issue("http://127.0.0.1:49152/")).toThrow(
      "scope",
    );
  });
});
