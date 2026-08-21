import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import {
  NEW_SESSION_TICKET_ISSUE_PATH,
  NEW_SESSION_TICKET_REDEEM_PATH,
} from "../shared/new-session-ticket.js";
import type { AccessConfig } from "./access-config.js";
import { attachNewSessionEndpoint } from "./new-session-endpoint.js";
import { NewSessionTicketStore } from "./new-session-tickets.js";

describe("new-session HTTP authentication", () => {
  it("binds one-time tickets to the authenticated gateway origin", async () => {
    const app = express();
    let config: AccessConfig | undefined;
    let nextTicket = 1;
    const workingDirectory = vi.fn(async () => "/source/project");
    attachNewSessionEndpoint(app, {
      accessConfig: () => config,
      tickets: new NewSessionTicketStore({
        randomTicket: () => Buffer.alloc(32, nextTicket++).toString("base64url"),
      }),
      workingDirectory,
    });
    const server = createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );

    try {
      const address = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${address.port}`;
      const token = "gateway-token-for-endpoint-test";
      config = { allowedOrigins: [origin], loopback: true, token };
      const malformed = await fetch(
        `${origin}${NEW_SESSION_TICKET_ISSUE_PATH}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Origin: origin,
          },
          body: JSON.stringify({
            sessionId: "not-a-session",
            sessionCapability: "A".repeat(43),
          }),
        },
      );
      expect(malformed.status).toBe(400);
      expect(workingDirectory).not.toHaveBeenCalled();

      const issue = await fetch(`${origin}${NEW_SESSION_TICKET_ISSUE_PATH}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: JSON.stringify({
          sessionId: "a".repeat(32),
          sessionCapability: "A".repeat(43),
        }),
      });
      expect(issue.status).toBe(201);
      const { ticket } = (await issue.json()) as { ticket: string };
      expect(workingDirectory).toHaveBeenCalledWith(
        "a".repeat(32),
        "A".repeat(43),
      );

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
      await expect(accepted.json()).resolves.toEqual({
        token,
        launchToken: Buffer.alloc(32, 2).toString("base64url"),
        expiresAt: expect.any(Number),
      });
      expect((await redeem()).status).toBe(403);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
  });
});
