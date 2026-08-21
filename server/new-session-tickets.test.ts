import { describe, expect, it } from "vitest";
import { NewSessionTicketStore } from "./new-session-tickets.js";

function ticket(index: number): string {
  return Buffer.alloc(32, index).toString("base64url");
}

describe("new-session tickets", () => {
  it("consumes a ticket exactly once before its deadline", () => {
    let now = 1_000;
    let next = 1;
    const store = new NewSessionTicketStore({
      now: () => now,
      randomTicket: () => ticket(next++),
      ttlMs: 30_000,
    });
    const issued = store.issue("/source/project");

    expect(issued).toEqual({ ticket: ticket(1), expiresAt: 31_000 });
    now = 30_999;
    const launch = store.redeem(issued.ticket);
    expect(launch).toEqual({ launchToken: ticket(2), expiresAt: 60_999 });
    expect(store.redeem(issued.ticket)).toBeUndefined();
    expect(store.consumeLaunch(launch?.launchToken)).toBe("/source/project");
    expect(store.consumeLaunch(launch?.launchToken)).toBeUndefined();
  });

  it("rejects expired and malformed tickets without retaining them", () => {
    let now = 5_000;
    const store = new NewSessionTicketStore({
      now: () => now,
      randomTicket: () => ticket(2),
      ttlMs: 10,
    });
    const issued = store.issue("/tmp");
    now += 10;

    expect(store.redeem(issued.ticket)).toBeUndefined();
    expect(store.redeem("not-a-ticket")).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("bounds memory by evicting the oldest live ticket", () => {
    let next = 1;
    const store = new NewSessionTicketStore({
      maxTickets: 2,
      randomTicket: () => ticket(next++),
    });
    const first = store.issue("/one");
    const second = store.issue("/two");
    const third = store.issue("/three");

    expect(store.size).toBe(2);
    expect(store.redeem(first.ticket)).toBeUndefined();
    expect(store.redeem(second.ticket)).toBeDefined();
    expect(store.redeem(third.ticket)).toBeDefined();
  });
});
