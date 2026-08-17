import { timingSafeEqual } from "node:crypto";
import type { Express, Request } from "express";
import express from "express";
import {
  NEW_SESSION_TICKET_ISSUE_PATH,
  NEW_SESSION_TICKET_REDEEM_PATH,
} from "../shared/new-session-ticket.js";
import type { AccessConfig } from "./access-config.js";
import { NewSessionTicketStore } from "./new-session-tickets.js";
import { hasSameOrigin } from "./websocket-policy.js";

function secretsMatch(candidate: string | undefined, expected: string): boolean {
  const candidateBytes = Buffer.from(candidate ?? "", "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return (
    candidateBytes.length === expectedBytes.length &&
    timingSafeEqual(candidateBytes, expectedBytes)
  );
}

function bearerToken(request: Request): string | undefined {
  const authorization = request.header("authorization");
  return authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
}

export interface NewSessionEndpointOptions {
  readonly accessConfig: () => AccessConfig | undefined;
  readonly tickets?: NewSessionTicketStore;
}

export function attachNewSessionEndpoint(
  app: Express,
  options: NewSessionEndpointOptions,
): NewSessionTicketStore {
  const tickets = options.tickets ?? new NewSessionTicketStore();
  const parseJson = express.json({ limit: "1kb", strict: true });

  app.post(NEW_SESSION_TICKET_ISSUE_PATH, parseJson, (request, response) => {
    const config = options.accessConfig();
    if (
      config?.token === undefined ||
      !hasSameOrigin(request.headers) ||
      !config.allowedOrigins.includes(request.header("origin") ?? "") ||
      !secretsMatch(bearerToken(request), config.token)
    ) {
      response.status(403).type("text/plain").send("forbidden");
      return;
    }
    if (
      typeof request.body !== "object" ||
      request.body === null ||
      Object.keys(request.body as object).length !== 0
    ) {
      response.status(400).type("text/plain").send("invalid request");
      return;
    }

    response.status(201).json(tickets.issue());
  });

  app.post(NEW_SESSION_TICKET_REDEEM_PATH, parseJson, (request, response) => {
    const config = options.accessConfig();
    const body = request.body as { ticket?: unknown } | null;
    if (
      config?.token === undefined ||
      !hasSameOrigin(request.headers) ||
      !config.allowedOrigins.includes(request.header("origin") ?? "")
    ) {
      response.status(403).type("text/plain").send("forbidden");
      return;
    }
    if (
      body === null ||
      typeof body !== "object" ||
      Object.keys(body).length !== 1 ||
      !("ticket" in body)
    ) {
      response.status(400).type("text/plain").send("invalid request");
      return;
    }
    if (!tickets.consume(body.ticket)) {
      response.status(403).type("text/plain").send("invalid ticket");
      return;
    }

    response.json({ token: config.token });
  });

  return tickets;
}
