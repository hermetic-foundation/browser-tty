export const SYNCHRONIZED_OUTPUT_TIMEOUT_MS = 1_000;

export type SynchronizedOutputGateState =
  | "idle"
  | "held"
  | "passthrough";

export type SynchronizedOutputRenderReason =
  | "immediate"
  | "completed"
  | "timeout"
  | "passthrough"
  | "stream-end";

/** State sampled from the terminal core after one semantic output update. */
export interface SynchronizedOutputUpdate<Snapshot> {
  readonly generation: number;
  readonly snapshot: Snapshot;
  readonly synchronized: boolean;
}

export interface SynchronizedOutputGateCallbacks<Snapshot> {
  /** Cancel any render already queued before a synchronized block opened. */
  readonly onHold?: (generation: number) => void;
  /** Deliver the newest atomic snapshot when painting is allowed. */
  readonly onRender: (
    snapshot: Snapshot,
    reason: SynchronizedOutputRenderReason,
  ) => void;
}

/**
 * Gates presentation snapshots while DEC synchronized-output mode (2026) is
 * active. Canonical terminal parsing remains immediate; only painting waits.
 *
 * A timeout changes the current generation to passthrough mode so malformed
 * or abandoned transactions cannot freeze rendering forever. A later
 * generation starts a fresh held transaction with its own deadline.
 */
export class SynchronizedOutputGate<Snapshot> {
  readonly #callbacks: SynchronizedOutputGateCallbacks<Snapshot>;
  readonly #timeoutMs: number;

  #destroyed = false;
  #fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  #generation = 0;
  #hasPending = false;
  #pending: Snapshot | undefined;
  #state: SynchronizedOutputGateState = "idle";

  public constructor(
    callbacks: SynchronizedOutputGateCallbacks<Snapshot>,
    timeoutMs = SYNCHRONIZED_OUTPUT_TIMEOUT_MS,
  ) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("synchronized output timeout must be positive");
    }
    this.#callbacks = callbacks;
    this.#timeoutMs = timeoutMs;
  }

  public get state(): SynchronizedOutputGateState {
    return this.#state;
  }

  public submit(update: SynchronizedOutputUpdate<Snapshot>): void {
    if (this.#destroyed) return;
    assertGeneration(update.generation);
    this.#pending = update.snapshot;
    this.#hasPending = true;

    if (!update.synchronized) {
      const reason = this.#state === "held" ? "completed" : "immediate";
      if (this.#state === "held") this.#cancelFallback();
      this.#state = "idle";
      this.#flush(reason);
      return;
    }

    if (
      this.#state === "held" &&
      update.generation !== this.#generation
    ) {
      // The core observed close+open within one write. There is no old-frame
      // snapshot to expose, so keep holding and restart from the new opening.
      this.#armFallback(update.generation);
      return;
    }

    if (
      this.#state === "passthrough" &&
      update.generation !== this.#generation
    ) {
      this.#state = "idle";
    }

    if (this.#state === "held") return;
    if (this.#state === "passthrough") {
      this.#flush("passthrough");
      return;
    }

    this.#state = "held";
    this.#armFallback(update.generation);
    this.#callbacks.onHold?.(update.generation);
  }

  /** Cancel a held transaction without rendering it; the gate remains usable. */
  public clear(): void {
    this.#cancelFallback();
    this.#hasPending = false;
    this.#pending = undefined;
    this.#state = "idle";
  }

  /** Flush the newest state when the terminal byte stream has definitively ended. */
  public finish(): void {
    if (this.#destroyed) return;
    this.#cancelFallback();
    this.#state = "idle";
    this.#flush("stream-end");
  }

  /** Permanently stop the gate and release its fallback timer and snapshot. */
  public destroy(): void {
    if (this.#destroyed) return;
    this.clear();
    this.#destroyed = true;
  }

  #armFallback(generation: number): void {
    this.#cancelFallback();
    this.#generation = generation;
    this.#fallbackTimer = setTimeout(() => {
      if (
        this.#destroyed ||
        this.#state !== "held" ||
        this.#generation !== generation
      ) {
        return;
      }
      this.#fallbackTimer = undefined;
      this.#state = "passthrough";
      this.#flush("timeout");
    }, this.#timeoutMs);
  }

  #cancelFallback(): void {
    if (this.#fallbackTimer === undefined) return;
    clearTimeout(this.#fallbackTimer);
    this.#fallbackTimer = undefined;
  }

  #flush(reason: SynchronizedOutputRenderReason): void {
    if (!this.#hasPending) return;
    const snapshot = this.#pending;
    this.#hasPending = false;
    this.#pending = undefined;
    this.#callbacks.onRender(snapshot as Snapshot, reason);
  }
}

function assertGeneration(generation: number): void {
  if (!Number.isInteger(generation) || generation < 0) {
    throw new RangeError(
      "synchronized output generation must be a non-negative integer",
    );
  }
}
