import { describe, expect, it } from "vitest";
import {
  appearanceCookie,
  appearanceCookieHeader,
  appearanceCookieHeaders,
} from "./auth-cookie.js";

describe("appearance authentication cookies", () => {
  it("keeps the legacy header and issues equal cookies for both narrow paths", () => {
    const token = "appearance secret";
    const cookie = appearanceCookie(token);
    const headers = appearanceCookieHeaders(token, false);

    expect(headers).toHaveLength(2);
    expect(headers[0]).toBe(appearanceCookieHeader(token, false));
    expect(headers[0]).toContain("Path=/api/v1/appearance");
    expect(headers[1]).toContain("Path=/api/v2/appearance");
    for (const header of headers) {
      expect(header).toContain(`${cookie.name}=${cookie.value}`);
      expect(header).toContain("HttpOnly; SameSite=Strict");
      expect(header).not.toContain("Secure");
      expect(header).not.toContain("Path=/api;");
    }
    expect(Object.isFrozen(headers)).toBe(true);
  });

  it("marks both route-scoped cookies secure without exposing the token", () => {
    const token = "密钥\n token";
    for (const header of appearanceCookieHeaders(token, true)) {
      expect(header).toContain("; Secure");
      expect(header).not.toContain(token);
    }
  });
});
