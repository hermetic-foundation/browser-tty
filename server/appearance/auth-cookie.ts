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

function appearanceCookieHeaderForPath(
  token: string,
  secure: boolean,
  path: "/api/v1/appearance" | "/api/v2/appearance",
): string {
  const cookie = appearanceCookie(token);
  return (
    `${cookie.name}=${cookie.value}; Path=${path}; ` +
    `HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`
  );
}

export function appearanceCookieHeader(token: string, secure: boolean): string {
  return appearanceCookieHeaderForPath(token, secure, "/api/v1/appearance");
}

/** Issue equal, narrowly scoped cookies for both catalog route generations. */
export function appearanceCookieHeaders(
  token: string,
  secure: boolean,
): readonly [string, string] {
  return Object.freeze([
    appearanceCookieHeaderForPath(token, secure, "/api/v1/appearance"),
    appearanceCookieHeaderForPath(token, secure, "/api/v2/appearance"),
  ]);
}
