import { createHash, createHmac } from "node:crypto";

export function appearanceCookie(token: string): {
  readonly name: string;
  readonly value: string;
} {
  const nameDigest = createHash("sha256")
    .update("browser-tty appearance cookie name\0")
    .update(token)
    .digest("hex")
    .slice(0, 24);
  const value = createHmac("sha256", token)
    .update("browser-tty appearance cookie value v1")
    .digest("base64url");
  return { name: `browser_tty_appearance_${nameDigest}`, value };
}

export function appearanceCookieHeader(token: string, secure: boolean): string {
  const cookie = appearanceCookie(token);
  return (
    `${cookie.name}=${cookie.value}; Path=/api/v1/appearance; ` +
    `HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`
  );
}
