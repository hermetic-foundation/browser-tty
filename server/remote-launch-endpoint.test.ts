import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import {
  REMOTE_LAUNCH_QUERY_KEY,
  REMOTE_LAUNCH_TICKET_MINT_PATH,
  REMOTE_LAUNCH_TICKET_REDEEM_PATH,
} from "../shared/remote-access.js";
import type { AccessConfig } from "./access-config.js";
import {
  attachRemoteLaunchEndpoint,
  authorizeRemoteLaunchUpgrade,
} from "./remote-launch-endpoint.js";
import { RemoteLaunchTicketStore } from "./remote-launch-tickets.js";

const gatewayToken = "g".repeat(43);
const nonce = "0123456789abcdef0123456789abcdef";

function secret(index: number): string {
  return Buffer.alloc(32, index).toString("base64url");
}

describe("remote-launch HTTP authentication", () => {
  it("mints privately, redeems by exact origin, and never returns the bearer", async () => {
    const app = express();
    let config: AccessConfig | undefined;
    let next = 1;
    const tickets = attachRemoteLaunchEndpoint(app, {
      accessConfig: () => config,
      runtimeCredentials: { nonce, token: gatewayToken },
      tickets: new RemoteLaunchTicketStore({
        randomSecret: () => secret(next++),
      }),
    });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${address.port}`;
      config = { allowedOrigins: [origin], loopback: true, token: gatewayToken };
      const mint = (headers: Record<string, string>) =>
        fetch(`${origin}${REMOTE_LAUNCH_TICKET_MINT_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin, ...headers },
          body: JSON.stringify({ origin }),
        });

      expect((await mint({})).status).toBe(403);
      expect((await mint({
        Authorization: `Bearer ${gatewayToken}`,
        "X-Browser-TTY-Nonce": "wrong",
      })).status).toBe(403);
      const issued = await mint({
        Authorization: `Bearer ${gatewayToken}`,
        "X-Browser-TTY-Nonce": nonce,
      });
      expect(issued.status).toBe(201);
      const issuedText = await issued.text();
      expect(issuedText).not.toContain(gatewayToken);
      expect(issuedText).not.toContain(nonce);
      const { ticket } = JSON.parse(issuedText) as { ticket: string };

      const crossOrigin = await fetch(
        `${origin}${REMOTE_LAUNCH_TICKET_REDEEM_PATH}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://attacker.example",
          },
          body: JSON.stringify({ ticket }),
        },
      );
      expect(crossOrigin.status).toBe(403);

      const redeem = () => fetch(
        `${origin}${REMOTE_LAUNCH_TICKET_REDEEM_PATH}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ ticket }),
        },
      );
      const accepted = await redeem();
      expect(accepted.status).toBe(200);
      const acceptedText = await accepted.text();
      expect(acceptedText).not.toContain(gatewayToken);
      expect(accepted.headers.get("set-cookie")).not.toContain(gatewayToken);
      const body = JSON.parse(acceptedText) as { launchToken: string };
      expect(Object.keys(body).sort()).toEqual(["expiresAt", "launchToken"]);
      expect(
        tickets.consumeLaunch(body.launchToken, origin),
      ).toBe(true);
      expect((await redeem()).status).toBe(403);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error === undefined ? resolve() : reject(error)),
      );
    }
  });
});

describe("remote-launch WebSocket authorization", () => {
  function request(
    origin: string,
    launchToken: string,
    suffix = "",
    protocols = "browser-tty",
  ): IncomingMessage {
    return {
      headers: {
        host: "127.0.0.1:49152",
        origin,
        "sec-websocket-protocol": protocols,
      },
      url:
        `/terminal?cols=80&rows=24&protocol=2&${REMOTE_LAUNCH_QUERY_KEY}=` +
        `${launchToken}${suffix}`,
    } as IncomingMessage;
  }

  it("consumes only a clean capability bound to exact Host and Origin", () => {
    let next = 1;
    const origin = "http://127.0.0.1:49152";
    const config: AccessConfig = {
      allowedOrigins: [origin],
      loopback: true,
      token: gatewayToken,
    };
    const tickets = new RemoteLaunchTicketStore({
      randomSecret: () => secret(next++),
    });
    const mintLaunch = () => {
      const ticket = tickets.issue(origin);
      return tickets.redeem(ticket.ticket, origin)!.launchToken;
    };

    const wrongOriginToken = mintLaunch();
    expect(
      authorizeRemoteLaunchUpgrade(
        request("http://127.0.0.1:49153", wrongOriginToken),
        config,
        tickets,
      ),
    ).toEqual({ kind: "denied" });
    expect(
      authorizeRemoteLaunchUpgrade(request(origin, wrongOriginToken), config, tickets),
    ).toEqual({ kind: "allowed" });
    expect(
      authorizeRemoteLaunchUpgrade(request(origin, wrongOriginToken), config, tickets),
    ).toEqual({ kind: "denied" });

    const mixedToken = mintLaunch();
    expect(authorizeRemoteLaunchUpgrade(
      request(origin, mixedToken, "&sessionId=" + "a".repeat(32)),
      config,
      tickets,
    )).toEqual({ kind: "denied" });
    const bearerToken = mintLaunch();
    expect(authorizeRemoteLaunchUpgrade(
      request(origin, bearerToken, "", "browser-tty, browser-tty.auth.secret"),
      config,
      tickets,
    )).toEqual({ kind: "denied" });
  });
});
