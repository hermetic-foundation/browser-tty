import { createHash, randomBytes } from "node:crypto";
import { NEW_SESSION_TICKET_PATTERN } from "../shared/new-session-ticket.js";

export const NEW_SESSION_TICKET_BYTES = 32;
export const NEW_SESSION_TICKET_TTL_MS = 30_000;
export const MAX_NEW_SESSION_TICKETS = 128;

interface TicketRecord {
  readonly expiresAt: number;
}

export interface NewSessionTicket {
  readonly ticket: string;
  readonly expiresAt: number;
}

export interface NewSessionTicketStoreOptions {
  readonly maxTickets?: number;
  readonly now?: () => number;
  readonly randomTicket?: () => string;
  readonly ttlMs?: number;
}

function ticketDigest(ticket: string): string {
  return createHash("sha256").update(ticket, "utf8").digest("base64url");
}

export class NewSessionTicketStore {
  readonly #maxTickets: number;
  readonly #now: () => number;
  readonly #randomTicket: () => string;
  readonly #ttlMs: number;
  readonly #tickets = new Map<string, TicketRecord>();

  public constructor(options: NewSessionTicketStoreOptions = {}) {
    this.#maxTickets = options.maxTickets ?? MAX_NEW_SESSION_TICKETS;
    this.#now = options.now ?? Date.now;
    this.#randomTicket =
      options.randomTicket ??
      (() => randomBytes(NEW_SESSION_TICKET_BYTES).toString("base64url"));
    this.#ttlMs = options.ttlMs ?? NEW_SESSION_TICKET_TTL_MS;
    if (
      !Number.isSafeInteger(this.#maxTickets) ||
      this.#maxTickets < 1 ||
      !Number.isSafeInteger(this.#ttlMs) ||
      this.#ttlMs < 1
    ) {
      throw new Error("New-session ticket limits are invalid.");
    }
  }

  public get size(): number {
    this.#prune(this.#now());
    return this.#tickets.size;
  }

  public issue(): NewSessionTicket {
    const now = this.#now();
    this.#prune(now);
    while (this.#tickets.size >= this.#maxTickets) {
      const oldest = this.#tickets.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#tickets.delete(oldest);
    }

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const ticket = this.#randomTicket();
      if (!NEW_SESSION_TICKET_PATTERN.test(ticket)) {
        throw new Error("The ticket generator returned an invalid value.");
      }
      const digest = ticketDigest(ticket);
      if (this.#tickets.has(digest)) continue;
      const expiresAt = now + this.#ttlMs;
      this.#tickets.set(digest, { expiresAt });
      return { ticket, expiresAt };
    }
    throw new Error("Unable to allocate a unique new-session ticket.");
  }

  public consume(ticket: unknown): boolean {
    if (typeof ticket !== "string" || !NEW_SESSION_TICKET_PATTERN.test(ticket)) {
      return false;
    }
    const digest = ticketDigest(ticket);
    const record = this.#tickets.get(digest);
    if (record === undefined) return false;

    // Delete before evaluating expiry or returning success so every observed
    // ticket is single-use even under concurrent redemption attempts.
    this.#tickets.delete(digest);
    return record.expiresAt > this.#now();
  }

  #prune(now: number): void {
    for (const [digest, record] of this.#tickets) {
      if (record.expiresAt > now) continue;
      this.#tickets.delete(digest);
    }
  }
}
