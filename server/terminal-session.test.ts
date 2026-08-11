import { describe, expect, it } from "vitest";
import { outputFlowAction } from "./terminal-session.js";

describe("terminal output flow control", () => {
  it("pauses at the high-water mark and resumes only at the low-water mark", () => {
    expect(outputFlowAction(64 * 1024 - 1, false)).toBeUndefined();
    expect(outputFlowAction(64 * 1024, false)).toBe("pause");
    expect(outputFlowAction(32 * 1024, true)).toBeUndefined();
    expect(outputFlowAction(16 * 1024, true)).toBe("resume");
  });
});
