import { createHash, randomBytes } from "node:crypto";
import {
  NEW_SESSION_LAUNCH_PATTERN,
  NEW_SESSION_TICKET_PATTERN,
} from "../shared/new-session-ticket.js";

export const NEW_SESSION_TICKET_BYTES = 32;
export const NEW_SESSION_TICKET_TTL_MS = 30_000;
export const MAX_NEW_SESSION_TICKETS = 128;

interface TicketRecord {
  readonly expiresAt: number;
  readonly cwd: string;
}

export interface NewSessionTicket {
  readonly ticket: string;
  readonly expiresAt: number;
}

export interface NewSessionLaunch {
  readonly launchToken: string;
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
  readonly #launches = new Map<string, TicketRecord>();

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
    return this.#tickets.size + this.#launches.size;
  }

  public issue(cwd: string): NewSessionTicket {
    if (cwd.length === 0) throw new Error("The source working directory is invalid.");
    const now = this.#now();
    this.#prune(now);
    this.#makeRoom();

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const ticket = this.#randomTicket();
      if (!NEW_SESSION_TICKET_PATTERN.test(ticket)) {
        throw new Error("The ticket generator returned an invalid value.");
      }
      const digest = ticketDigest(ticket);
      if (this.#tickets.has(digest) || this.#launches.has(digest)) continue;
      const expiresAt = now + this.#ttlMs;
      this.#tickets.set(digest, { expiresAt, cwd });
      return { ticket, expiresAt };
    }
    throw new Error("Unable to allocate a unique new-session ticket.");
  }

  public redeem(ticket: unknown): NewSessionLaunch | undefined {
    if (typeof ticket !== "string" || !NEW_SESSION_TICKET_PATTERN.test(ticket)) {
      return undefined;
    }
    const digest = ticketDigest(ticket);
    const record = this.#tickets.get(digest);
    if (record === undefined) return undefined;

    // Delete before evaluating expiry or returning success so every observed
    // ticket is single-use even under concurrent redemption attempts.
    this.#tickets.delete(digest);
    const now = this.#now();
    if (record.expiresAt <= now) return undefined;
    this.#prune(now);
    this.#makeRoom();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const launchToken = this.#randomTicket();
      if (!NEW_SESSION_LAUNCH_PATTERN.test(launchToken)) {
        throw new Error("The ticket generator returned an invalid value.");
      }
      const launchDigest = ticketDigest(launchToken);
      if (
        launchDigest === digest ||
        this.#tickets.has(launchDigest) ||
        this.#launches.has(launchDigest)
      ) {
        continue;
      }
      const expiresAt = now + this.#ttlMs;
      this.#launches.set(launchDigest, { expiresAt, cwd: record.cwd });
      return { launchToken, expiresAt };
    }
    throw new Error("Unable to allocate a unique new-session launch token.");
  }

  public consumeLaunch(launchToken: unknown): string | undefined {
    if (
      typeof launchToken !== "string" ||
      !NEW_SESSION_LAUNCH_PATTERN.test(launchToken)
    ) {
      return undefined;
    }
    const digest = ticketDigest(launchToken);
    const record = this.#launches.get(digest);
    if (record === undefined) return undefined;
    this.#launches.delete(digest);
    return record.expiresAt > this.#now() ? record.cwd : undefined;
  }

  #makeRoom(): void {
    while (this.#tickets.size + this.#launches.size >= this.#maxTickets) {
      const ticket = this.#tickets.entries().next().value as
        | [string, TicketRecord]
        | undefined;
      const launch = this.#launches.entries().next().value as
        | [string, TicketRecord]
        | undefined;
      if (ticket === undefined && launch === undefined) break;
      if (
        launch === undefined ||
        (ticket !== undefined && ticket[1].expiresAt <= launch[1].expiresAt)
      ) {
        this.#tickets.delete(ticket![0]);
      } else {
        this.#launches.delete(launch[0]);
      }
    }
  }

  #prune(now: number): void {
    for (const [digest, record] of this.#tickets) {
      if (record.expiresAt > now) continue;
      this.#tickets.delete(digest);
    }
    for (const [digest, record] of this.#launches) {
      if (record.expiresAt > now) continue;
      this.#launches.delete(digest);
    }
  }
}
