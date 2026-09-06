import { createHash, randomBytes } from "node:crypto";
import { remoteWindowUrl } from "../shared/remote-window-url.js";
import {
  REMOTE_LAUNCH_CAPABILITY_PATTERN,
  REMOTE_LAUNCH_TICKET_PATTERN,
} from "../shared/remote-access.js";

export const REMOTE_LAUNCH_SECRET_BYTES = 32;
export const REMOTE_LAUNCH_TTL_MS = 30_000;
export const MAX_REMOTE_LAUNCH_SECRETS = 128;

interface RemoteLaunchRecord {
  readonly expiresAt: number;
  readonly origin: string;
}

export interface RemoteLaunchTicket {
  readonly ticket: string;
  readonly expiresAt: number;
}

export interface RemoteLaunchCapability {
  readonly launchToken: string;
  readonly expiresAt: number;
}

export interface RemoteLaunchTicketStoreOptions {
  readonly maxSecrets?: number;
  readonly now?: () => number;
  readonly randomSecret?: () => string;
  readonly ttlMs?: number;
}

function secretDigest(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("base64url");
}

function isCanonicalHttpOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === "http:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.origin === origin
    );
  } catch {
    return false;
  }
}

export class RemoteLaunchTicketStore {
  readonly #maxSecrets: number;
  readonly #now: () => number;
  readonly #randomSecret: () => string;
  readonly #ttlMs: number;
  readonly #tickets = new Map<string, RemoteLaunchRecord>();
  readonly #launches = new Map<string, RemoteLaunchRecord>();

  public constructor(options: RemoteLaunchTicketStoreOptions = {}) {
    this.#maxSecrets = options.maxSecrets ?? MAX_REMOTE_LAUNCH_SECRETS;
    this.#now = options.now ?? Date.now;
    this.#randomSecret =
      options.randomSecret ??
      (() => randomBytes(REMOTE_LAUNCH_SECRET_BYTES).toString("base64url"));
    this.#ttlMs = options.ttlMs ?? REMOTE_LAUNCH_TTL_MS;
    if (
      !Number.isSafeInteger(this.#maxSecrets) ||
      this.#maxSecrets < 1 ||
      !Number.isSafeInteger(this.#ttlMs) ||
      this.#ttlMs < 1
    ) {
      throw new Error("Remote-launch ticket limits are invalid.");
    }
  }

  public get size(): number {
    this.#prune(this.#now());
    return this.#tickets.size + this.#launches.size;
  }

  public issue(origin: string, isolateWindow = false): RemoteLaunchTicket {
    if (!isCanonicalHttpOrigin(origin)) {
      throw new Error("Remote-launch scope is invalid.");
    }
    const now = this.#now();
    this.#prune(now);
    this.#makeRoom();
    const ticket = this.#allocate(REMOTE_LAUNCH_TICKET_PATTERN);
    const expiresAt = now + this.#ttlMs;
    this.#tickets.set(secretDigest(ticket), {
      expiresAt,
      origin: isolateWindow ? new URL(remoteWindowUrl(origin, ticket)).origin : origin,
    });
    return { ticket, expiresAt };
  }

  public redeem(
    ticket: unknown,
    origin: string,
  ): RemoteLaunchCapability | undefined {
    if (
      typeof ticket !== "string" ||
      !REMOTE_LAUNCH_TICKET_PATTERN.test(ticket)
    ) {
      return undefined;
    }
    const digest = secretDigest(ticket);
    const record = this.#tickets.get(digest);
    if (record === undefined) return undefined;

    // Delete before checking the binding and deadline: any observed ticket is
    // single-use, including concurrent or deliberately invalid redemption.
    this.#tickets.delete(digest);
    const now = this.#now();
    if (record.expiresAt <= now || record.origin !== origin) return undefined;

    this.#prune(now);
    this.#makeRoom();
    const launchToken = this.#allocate(REMOTE_LAUNCH_CAPABILITY_PATTERN, digest);
    const expiresAt = now + this.#ttlMs;
    this.#launches.set(secretDigest(launchToken), {
      ...record,
      expiresAt,
    });
    return { launchToken, expiresAt };
  }

  public consumeLaunch(launchToken: unknown, origin: string): boolean {
    if (
      typeof launchToken !== "string" ||
      !REMOTE_LAUNCH_CAPABILITY_PATTERN.test(launchToken)
    ) {
      return false;
    }
    const digest = secretDigest(launchToken);
    const record = this.#launches.get(digest);
    if (record === undefined) return false;
    this.#launches.delete(digest);
    return record.expiresAt > this.#now() && record.origin === origin;
  }

  #allocate(pattern: RegExp, excludedDigest?: string): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const secret = this.#randomSecret();
      if (!pattern.test(secret)) {
        throw new Error("The remote-launch secret generator returned an invalid value.");
      }
      const digest = secretDigest(secret);
      if (
        digest !== excludedDigest &&
        !this.#tickets.has(digest) &&
        !this.#launches.has(digest)
      ) {
        return secret;
      }
    }
    throw new Error("Unable to allocate a unique remote-launch secret.");
  }

  #makeRoom(): void {
    while (this.#tickets.size + this.#launches.size >= this.#maxSecrets) {
      const ticket = this.#tickets.entries().next().value as
        | [string, RemoteLaunchRecord]
        | undefined;
      const launch = this.#launches.entries().next().value as
        | [string, RemoteLaunchRecord]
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
      if (record.expiresAt <= now) this.#tickets.delete(digest);
    }
    for (const [digest, record] of this.#launches) {
      if (record.expiresAt <= now) this.#launches.delete(digest);
    }
  }
}
