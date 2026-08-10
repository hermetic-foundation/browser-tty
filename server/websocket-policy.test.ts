import { describe, expect, it } from "vitest";
import type { AccessConfig } from "./access-config.js";
import {
  evaluateWebSocketAccess,
  hasSameOrigin,
  isTerminalUpgradePath,
  validateRequestToken,
} from "./websocket-policy.js";

const localConfig: AccessConfig = {
  allowedOrigins: ["http://127.0.0.1:3000"],
  token: undefined,
  maxSessions: 4,
  loopback: true,
};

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

  it("rejects noncanonical and repeated security headers", () => {
    expect(
      hasSameOrigin({
        host: "localhost:4173",
        origin: "http://localhost:4173/",
      }),
    ).toBe(false);
    expect(
      hasSameOrigin({
        host: "localhost:4173",
        origin: ["http://localhost:4173", "https://attacker.example"],
      }),
    ).toBe(false);
  });
});

describe("validateRequestToken", () => {
  it("allows requests when token authentication is disabled", () => {
    expect(validateRequestToken("/terminal", undefined)).toBe(true);
  });

  it("accepts one matching, URL-encoded token", () => {
    expect(
      validateRequestToken("/terminal?token=a%20secret%2Bvalue", "a secret+value"),
    ).toBe(true);
  });

  it.each([
    "/terminal",
    "/terminal?token=wrong",
    "/terminal?token=expected&token=expected",
    undefined,
  ])("rejects a missing, incorrect, or repeated token in %s", (url) => {
    expect(validateRequestToken(url, "expected")).toBe(false);
  });
});

describe("evaluateWebSocketAccess", () => {
  it("allows an exact allowlisted Origin with a matching Host", () => {
    expect(
      evaluateWebSocketAccess(
        {
          url: "/terminal",
          headers: {
            host: "127.0.0.1:3000",
            origin: "http://127.0.0.1:3000",
          },
        },
        localConfig,
      ),
    ).toEqual({ allow: true });
  });

  it("rejects DNS-rebinding origins outside the explicit allowlist", () => {
    expect(
      evaluateWebSocketAccess(
        {
          url: "/terminal",
          headers: {
            host: "attacker.example:3000",
            origin: "http://attacker.example:3000",
          },
        },
        localConfig,
      ),
    ).toEqual({ allow: false, reason: "origin-not-allowed" });
  });

  it("rejects an allowlisted Origin when the Host does not match", () => {
    expect(
      evaluateWebSocketAccess(
        {
          url: "/terminal",
          headers: {
            host: "attacker.example:3000",
            origin: "http://127.0.0.1:3000",
          },
        },
        localConfig,
      ),
    ).toEqual({ allow: false, reason: "host-origin-mismatch" });
  });

  it.each([
    {
      headers: { origin: "http://127.0.0.1:3000" },
      reason: "invalid-host",
    },
    { headers: { host: "127.0.0.1:3000" }, reason: "invalid-origin" },
    {
      headers: {
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000/",
      },
      reason: "invalid-origin",
    },
  ])("rejects malformed request metadata as $reason", ({ headers, reason }) => {
    expect(
      evaluateWebSocketAccess({ url: "/terminal", headers }, localConfig),
    ).toEqual({ allow: false, reason });
  });

  it("enforces a configured token without exposing it in the decision", () => {
    const tokenConfig: AccessConfig = {
      ...localConfig,
      token: "server secret",
    };
    const request = {
      headers: {
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
      },
    };

    expect(
      evaluateWebSocketAccess(
        { ...request, url: "/terminal?token=server%20secret" },
        tokenConfig,
      ),
    ).toEqual({ allow: true });
    expect(
      evaluateWebSocketAccess(
        { ...request, url: "/terminal?token=wrong" },
        tokenConfig,
      ),
    ).toEqual({ allow: false, reason: "invalid-token" });
  });
});
