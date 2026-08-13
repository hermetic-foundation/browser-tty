import { describe, expect, it } from "vitest";
import { drainTerminalResponses } from "./terminal-responses.js";

describe("drainTerminalResponses", () => {
  it("sends every queued response in FIFO order", () => {
    const responses = ["foreground", "background"];
    const sent: string[] = [];
    expect(
      drainTerminalResponses(
        { getResponse: () => responses.shift() ?? null },
        (response) => sent.push(response),
      ),
    ).toBe(2);
    expect(sent).toEqual(["foreground", "background"]);
  });

  it("does nothing when the queue is empty", () => {
    const sent: string[] = [];
    expect(
      drainTerminalResponses(
        { getResponse: () => null },
        (response) => sent.push(response),
      ),
    ).toBe(0);
    expect(sent).toEqual([]);
  });
});
