import { describe, expect, it } from "vitest";
import { hasSameOrigin, isTerminalUpgradePath } from "./websocket-policy.js";

describe("isTerminalUpgradePath", () => {
  it("accepts only the terminal endpoint", () => {
    expect(isTerminalUpgradePath("/terminal", "localhost:3000")).toBe(true);
    expect(isTerminalUpgradePath("/terminal?debug=1", "localhost:3000")).toBe(
      true,
    );
    expect(isTerminalUpgradePath("/other", "localhost:3000")).toBe(false);
  });

  it("rejects malformed or incomplete requests", () => {
    expect(isTerminalUpgradePath(undefined, "localhost:3000")).toBe(false);
    expect(isTerminalUpgradePath("/terminal", undefined)).toBe(false);
  });
});

describe("hasSameOrigin", () => {
  it("accepts Playwright-style localhost and loopback origins", () => {
    expect(
      hasSameOrigin({
        host: "localhost:4173",
        origin: "http://localhost:4173",
      }),
    ).toBe(true);
    expect(
      hasSameOrigin({
        host: "127.0.0.1:4173",
        origin: "http://127.0.0.1:4173",
      }),
    ).toBe(true);
  });

  it("rejects cross-origin and originless upgrades", () => {
    expect(
      hasSameOrigin({
        host: "localhost:4173",
        origin: "https://attacker.example",
      }),
    ).toBe(false);
    expect(hasSameOrigin({ host: "localhost:4173" })).toBe(false);
  });
});
