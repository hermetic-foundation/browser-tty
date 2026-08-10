import type { TerminalSnapshot } from "./snapshot.js";
import type { VisualRowShift } from "./visual-rows.js";

export interface PendingTerminalPresentation {
  readonly reset: boolean;
  readonly shift: VisualRowShift | null;
  readonly snapshot: TerminalSnapshot;
}

/**
 * A one-slot mailbox for the next animation frame.
 *
 * Intermediate canonical snapshots cannot be painted before that frame, so
 * retaining them only multiplies full-grid cell storage. The mailbox keeps the
 * newest canonical state and coalesces compatible semantic shifts. If queued
 * updates replace an entire region or mix regions, it requests a safe snap.
 */
export class SnapshotMailbox {
  private pending: PendingTerminalPresentation | undefined;

  public get size(): 0 | 1 {
    return this.pending === undefined ? 0 : 1;
  }

  public replace(
    snapshot: TerminalSnapshot,
    shift: VisualRowShift | null = null,
    reset = false,
  ): void {
    const incoming: PendingTerminalPresentation = {
      reset,
      shift,
      snapshot,
    };
    this.pending =
      this.pending === undefined
        ? incoming
        : coalescePresentations(this.pending, incoming);
  }

  public take(): PendingTerminalPresentation | undefined {
    const presentation = this.pending;
    this.pending = undefined;
    return presentation;
  }

  public clear(): void {
    this.pending = undefined;
  }
}

export function coalescePresentations(
  previous: PendingTerminalPresentation,
  next: PendingTerminalPresentation,
): PendingTerminalPresentation {
  if (
    previous.reset ||
    next.reset ||
    previous.snapshot.cols !== next.snapshot.cols ||
    previous.snapshot.rows !== next.snapshot.rows ||
    previous.snapshot.usingAltScreen !== next.snapshot.usingAltScreen
  ) {
    return { ...next, reset: true, shift: null };
  }

  if (next.shift === null) {
    return { ...next, shift: previous.shift };
  }
  if (previous.shift === null) {
    return next;
  }
  if (!sameRegion(previous.shift, next.shift)) {
    return { ...next, reset: true, shift: null };
  }

  const deltaRows = previous.shift.deltaRows + next.shift.deltaRows;
  const regionSize = next.shift.region.end - next.shift.region.start;
  if (deltaRows === 0) {
    return { ...next, shift: null };
  }
  if (Math.abs(deltaRows) >= regionSize) {
    return { ...next, reset: true, shift: null };
  }
  return {
    ...next,
    shift: { deltaRows, region: next.shift.region },
  };
}

function sameRegion(left: VisualRowShift, right: VisualRowShift): boolean {
  return (
    left.region.start === right.region.start &&
    left.region.end === right.region.end
  );
}
