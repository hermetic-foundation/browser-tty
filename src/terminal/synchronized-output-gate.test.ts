import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SYNCHRONIZED_OUTPUT_TIMEOUT_MS,
  SynchronizedOutputGate,
  type SynchronizedOutputRenderReason,
} from "./synchronized-output-gate.js";

interface RenderedSnapshot {
  reason: SynchronizedOutputRenderReason;
  snapshot: string;
}

function createGate(timeout = SYNCHRONIZED_OUTPUT_TIMEOUT_MS) {
  const rendered: RenderedSnapshot[] = [];
  const onHold = vi.fn<(generation: number) => void>();
  const gate = new SynchronizedOutputGate<string>(
    {
      onHold,
      onRender: (snapshot, reason) => rendered.push({ reason, snapshot }),
    },
    timeout,
  );
  return { gate, onHold, rendered };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SynchronizedOutputGate", () => {
  it("renders ordinary snapshots immediately", () => {
    const { gate, rendered } = createGate();

    gate.submit({ generation: 0, snapshot: "ordinary", synchronized: false });

    expect(gate.state).toBe("idle");
    expect(rendered).toEqual([
      { reason: "immediate", snapshot: "ordinary" },
    ]);
  });

  it("does not reserve undefined as an internal empty-snapshot sentinel", () => {
    const rendered: Array<{
      reason: SynchronizedOutputRenderReason;
      snapshot: undefined;
    }> = [];
    const gate = new SynchronizedOutputGate<undefined>({
      onRender: (snapshot, reason) => rendered.push({ reason, snapshot }),
    });

    gate.submit({ generation: 0, snapshot: undefined, synchronized: false });

    expect(rendered).toEqual([
      { reason: "immediate", snapshot: undefined },
    ]);
  });

  it("coalesces a held transaction and renders its completed snapshot once", () => {
    vi.useFakeTimers();
    const { gate, onHold, rendered } = createGate();

    gate.submit({ generation: 1, snapshot: "partial-a", synchronized: true });
    gate.submit({ generation: 1, snapshot: "partial-b", synchronized: true });
    expect(gate.state).toBe("held");
    expect(onHold).toHaveBeenCalledOnce();
    expect(rendered).toEqual([]);

    gate.submit({ generation: 1, snapshot: "complete", synchronized: false });
    vi.advanceTimersByTime(SYNCHRONIZED_OUTPUT_TIMEOUT_MS);

    expect(gate.state).toBe("idle");
    expect(rendered).toEqual([
      { reason: "completed", snapshot: "complete" },
    ]);
  });

  it("uses a fixed one-second fallback across ordinary partial payload", () => {
    vi.useFakeTimers();
    const { gate, rendered } = createGate();

    gate.submit({ generation: 4, snapshot: "partial-a", synchronized: true });
    vi.advanceTimersByTime(900);
    gate.submit({ generation: 4, snapshot: "partial-b", synchronized: true });
    vi.advanceTimersByTime(99);
    expect(rendered).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(gate.state).toBe("passthrough");
    expect(rendered).toEqual([
      { reason: "timeout", snapshot: "partial-b" },
    ]);
  });

  it("keeps rendering a timed-out generation in passthrough mode", () => {
    vi.useFakeTimers();
    const { gate, rendered } = createGate();

    gate.submit({ generation: 1, snapshot: "stalled", synchronized: true });
    vi.advanceTimersByTime(SYNCHRONIZED_OUTPUT_TIMEOUT_MS);
    gate.submit({ generation: 1, snapshot: "continued", synchronized: true });
    gate.submit({ generation: 1, snapshot: "closed", synchronized: false });

    expect(gate.state).toBe("idle");
    expect(rendered).toEqual([
      { reason: "timeout", snapshot: "stalled" },
      { reason: "passthrough", snapshot: "continued" },
      { reason: "immediate", snapshot: "closed" },
    ]);
  });

  it("restarts the deadline without painting a chained generation", () => {
    vi.useFakeTimers();
    const { gate, onHold, rendered } = createGate();

    gate.submit({ generation: 1, snapshot: "frame-one", synchronized: true });
    vi.advanceTimersByTime(600);
    gate.submit({ generation: 2, snapshot: "frame-two", synchronized: true });
    vi.advanceTimersByTime(999);
    expect(rendered).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(onHold).toHaveBeenCalledTimes(1);
    expect(rendered).toEqual([
      { reason: "timeout", snapshot: "frame-two" },
    ]);
  });

  it("holds a fresh generation after an earlier one entered passthrough", () => {
    vi.useFakeTimers();
    const { gate, onHold, rendered } = createGate();

    gate.submit({ generation: 8, snapshot: "stalled", synchronized: true });
    vi.advanceTimersByTime(SYNCHRONIZED_OUTPUT_TIMEOUT_MS);
    gate.submit({ generation: 9, snapshot: "fresh-partial", synchronized: true });

    expect(gate.state).toBe("held");
    expect(onHold).toHaveBeenCalledTimes(2);
    expect(rendered).toEqual([
      { reason: "timeout", snapshot: "stalled" },
    ]);

    gate.submit({ generation: 9, snapshot: "fresh-complete", synchronized: false });
    expect(rendered.at(-1)).toEqual({
      reason: "completed",
      snapshot: "fresh-complete",
    });
  });

  it("clears a timer and pending snapshot while remaining reusable", () => {
    vi.useFakeTimers();
    const { gate, onHold, rendered } = createGate();

    gate.submit({ generation: 2, snapshot: "discarded", synchronized: true });
    gate.clear();
    vi.advanceTimersByTime(SYNCHRONIZED_OUTPUT_TIMEOUT_MS);
    expect(gate.state).toBe("idle");
    expect(rendered).toEqual([]);

    gate.submit({ generation: 2, snapshot: "held-again", synchronized: true });
    expect(onHold).toHaveBeenCalledTimes(2);
    gate.submit({ generation: 2, snapshot: "kept", synchronized: false });
    expect(rendered).toEqual([{ reason: "completed", snapshot: "kept" }]);
  });

  it("flushes a held snapshot immediately when the byte stream ends", () => {
    vi.useFakeTimers();
    const { gate, rendered } = createGate();

    gate.submit({ generation: 5, snapshot: "final-partial", synchronized: true });
    gate.finish();
    vi.advanceTimersByTime(SYNCHRONIZED_OUTPUT_TIMEOUT_MS);

    expect(gate.state).toBe("idle");
    expect(rendered).toEqual([
      { reason: "stream-end", snapshot: "final-partial" },
    ]);
  });

  it("destroys idempotently and never flushes afterwards", () => {
    vi.useFakeTimers();
    const { gate, rendered } = createGate();

    gate.submit({ generation: 3, snapshot: "discarded", synchronized: true });
    gate.destroy();
    gate.destroy();
    vi.advanceTimersByTime(SYNCHRONIZED_OUTPUT_TIMEOUT_MS);
    gate.submit({ generation: 3, snapshot: "ignored", synchronized: false });

    expect(gate.state).toBe("idle");
    expect(rendered).toEqual([]);
  });

  it("rejects invalid generations and timeout configuration", () => {
    expect(() => createGate(0)).toThrow(/timeout/);
    const { gate } = createGate();
    expect(() =>
      gate.submit({ generation: -1, snapshot: "bad", synchronized: true }),
    ).toThrow(/generation/);
  });
});
