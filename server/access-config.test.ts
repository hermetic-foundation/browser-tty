import { describe, expect, it } from "vitest";
import {
  AccessConfigError,
  isLoopbackHost,
  readAccessConfig,
} from "./access-config.js";

describe("isLoopbackHost", () => {
  it.each(["localhost", "LOCALHOST", "127.0.0.1", "127.42.0.9", "::1", "[::1]"])(
    "recognizes loopback host %s",
    (host) => {
      expect(isLoopbackHost(host)).toBe(true);
    },
  );

  it.each(["0.0.0.0", "::", "192.168.1.10", "example.test", "localhost."])(
    "does not assume host %s is loopback",
    (host) => {
      expect(isLoopbackHost(host)).toBe(false);
    },
  );
});

describe("readAccessConfig", () => {
  it("defaults to the exact configured loopback HTTP origin", () => {
    expect(readAccessConfig({ host: "127.0.0.1", port: 3000 }, {})).toEqual({
      allowedOrigins: ["http://127.0.0.1:3000"],
      token: undefined,
      maxSessions: 4,
      loopback: true,
    });

    expect(readAccessConfig({ host: "::1", port: 80 }, {}).allowedOrigins).toEqual(
      ["http://[::1]"],
    );
  });

  it("supports an explicit allowlist and token on loopback", () => {
    const config = readAccessConfig(
      { host: "localhost", port: 3000 },
      {
        BROWSER_TTY_ALLOWED_ORIGINS:
          '["https://terminal.example","http://localhost:3000"]',
        BROWSER_TTY_TOKEN: "local secret token",
        BROWSER_TTY_MAX_SESSIONS: "8",
      },
    );

    expect(config).toEqual({
      allowedOrigins: [
        "https://terminal.example",
        "http://localhost:3000",
      ],
      token: "local secret token",
      maxSessions: 8,
      loopback: true,
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.allowedOrigins)).toBe(true);
  });

  it("requires both an allowlist and token for non-loopback binds", () => {
    expect(() =>
      readAccessConfig(
        { host: "0.0.0.0", port: 3000 },
        { BROWSER_TTY_TOKEN: "a sufficiently long secret" },
      ),
    ).toThrow(/BROWSER_TTY_ALLOWED_ORIGINS/);

    expect(() =>
      readAccessConfig(
        { host: "0.0.0.0", port: 3000 },
        { BROWSER_TTY_ALLOWED_ORIGINS: '["https://terminal.example"]' },
      ),
    ).toThrow(/BROWSER_TTY_TOKEN/);

    expect(() =>
      readAccessConfig(
        { host: "0.0.0.0", port: 3000 },
        {
          BROWSER_TTY_ALLOWED_ORIGINS: '["https://terminal.example"]',
          BROWSER_TTY_TOKEN: "   ",
        },
      ),
    ).toThrow(/BROWSER_TTY_TOKEN/);
  });

  it("accepts a fully configured non-loopback bind", () => {
    expect(
      readAccessConfig(
        { host: "0.0.0.0", port: 3000 },
        {
          BROWSER_TTY_ALLOWED_ORIGINS: '["https://terminal.example"]',
          BROWSER_TTY_TOKEN: "external secret token",
        },
      ),
    ).toEqual({
      allowedOrigins: ["https://terminal.example"],
      token: "external secret token",
      maxSessions: 4,
      loopback: false,
    });
  });

  it.each([
    "not JSON",
    "{}",
    "[]",
    '["http://localhost:3000/"]',
    '["https://EXAMPLE.test"]',
    '["ftp://example.test"]',
    '["https://user@example.test"]',
    '["https://example.test/path"]',
    '["https://example.test?query"]',
    '["https://example.test#fragment"]',
    "[42]",
  ])("rejects malformed origin configuration %s", (allowedOrigins) => {
    expect(() =>
      readAccessConfig(
        { host: "localhost", port: 3000 },
        { BROWSER_TTY_ALLOWED_ORIGINS: allowedOrigins },
      ),
    ).toThrow(AccessConfigError);
  });

  it("does not include a configured token in errors", () => {
    const secret = "never-print-this-token";
    let message = "";
    try {
      readAccessConfig(
        { host: "0.0.0.0", port: 3000 },
        { BROWSER_TTY_TOKEN: secret },
      );
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).not.toContain(secret);
  });

  it.each(["short", "x".repeat(8 * 1024 + 1)])(
    "rejects unsafe token length without echoing it",
    (token) => {
      let message = "";
      try {
        readAccessConfig(
          { host: "localhost", port: 3000 },
          { BROWSER_TTY_TOKEN: token },
        );
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toMatch(/BROWSER_TTY_TOKEN/);
      expect(message).not.toContain(token);
    },
  );

  it.each(["1", "32"])("accepts the session limit boundary %s", (value) => {
    expect(
      readAccessConfig(
        { host: "localhost", port: 3000 },
        { BROWSER_TTY_MAX_SESSIONS: value },
      ).maxSessions,
    ).toBe(Number(value));
  });

  it.each(["", "0", "33", "1.5", "four", "0x10"])(
    "rejects invalid session limit %s",
    (value) => {
      expect(() =>
        readAccessConfig(
          { host: "localhost", port: 3000 },
          { BROWSER_TTY_MAX_SESSIONS: value },
        ),
      ).toThrow(/BROWSER_TTY_MAX_SESSIONS/);
    },
  );
});
