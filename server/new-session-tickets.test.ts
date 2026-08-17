import { describe, expect, it } from "vitest";
import { NewSessionTicketStore } from "./new-session-tickets.js";

function ticket(index: number): string {
  return Buffer.alloc(32, index).toString("base64url");
}

describe("new-session tickets", () => {
  it("consumes a ticket exactly once before its deadline", () => {
    let now = 1_000;
    const store = new NewSessionTicketStore({
      now: () => now,
      randomTicket: () => ticket(1),
      ttlMs: 30_000,
    });
    const issued = store.issue();

    expect(issued).toEqual({ ticket: ticket(1), expiresAt: 31_000 });
    now = 30_999;
    expect(store.consume(issued.ticket)).toBe(true);
    expect(store.consume(issued.ticket)).toBe(false);
  });

  it("rejects expired and malformed tickets without retaining them", () => {
    let now = 5_000;
    const store = new NewSessionTicketStore({
      now: () => now,
      randomTicket: () => ticket(2),
      ttlMs: 10,
    });
    const issued = store.issue();
    now += 10;

    expect(store.consume(issued.ticket)).toBe(false);
    expect(store.consume("not-a-ticket")).toBe(false);
    expect(store.size).toBe(0);
  });

  it("bounds memory by evicting the oldest live ticket", () => {
    let next = 1;
    const store = new NewSessionTicketStore({
      maxTickets: 2,
      randomTicket: () => ticket(next++),
    });
    const first = store.issue();
    const second = store.issue();
    const third = store.issue();

    expect(store.size).toBe(2);
    expect(store.consume(first.ticket)).toBe(false);
    expect(store.consume(second.ticket)).toBe(true);
    expect(store.consume(third.ticket)).toBe(true);
  });
});
