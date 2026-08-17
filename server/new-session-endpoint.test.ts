import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import {
  NEW_SESSION_TICKET_ISSUE_PATH,
  NEW_SESSION_TICKET_REDEEM_PATH,
} from "../shared/new-session-ticket.js";
import type { AccessConfig } from "./access-config.js";
import { attachNewSessionEndpoint } from "./new-session-endpoint.js";

describe("new-session HTTP authentication", () => {
  it("binds one-time tickets to the authenticated gateway origin", async () => {
    const app = express();
    let config: AccessConfig | undefined;
    attachNewSessionEndpoint(app, { accessConfig: () => config });
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );

    try {
      const address = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${address.port}`;
      const token = "gateway-token-for-endpoint-test";
      config = { allowedOrigins: [origin], loopback: true, token };
      const issue = await fetch(`${origin}${NEW_SESSION_TICKET_ISSUE_PATH}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: "{}",
      });
      expect(issue.status).toBe(201);
      const { ticket } = (await issue.json()) as { ticket: string };

      const crossOrigin = await fetch(
        `${origin}${NEW_SESSION_TICKET_REDEEM_PATH}`,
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

      const redeem = () =>
        fetch(`${origin}${NEW_SESSION_TICKET_REDEEM_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ ticket }),
        });
      const accepted = await redeem();
      expect(accepted.status).toBe(200);
      await expect(accepted.json()).resolves.toEqual({ token });
      expect((await redeem()).status).toBe(403);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
  });
});
