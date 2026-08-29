import { describe, expect, it } from "vitest";
import type { PublicAppearanceCatalog } from "../../shared/appearance-protocol.js";
import {
  APPEARANCE_ENDPOINT,
  APPEARANCE_EVENTS_ENDPOINT,
  AppearanceClient,
  appearanceAuthorizationHeader,
  type AppearanceClientPlatform,
} from "./appearance-client.js";

const revision = "a".repeat(64);

function catalog(nextRevision = revision): unknown {
  const asset = (id: string) =>
    `/api/v1/appearance/assets/${nextRevision}/${id.repeat(32)}`;
  return {
    version: 2,
    revision: nextRevision,
    defaultProfile: "default",
    font: {
      preset: "jetbrains-mono-nerd",
      family: "BrowserTTY-default",
      size: 14,
      lineHeight: 1.4,
      features: ["liga", "calt"],
      faces: [
        { weight: 400, style: "normal", url: asset("1") },
        { weight: 700, style: "normal", url: asset("2") },
        { weight: 400, style: "italic", url: asset("3") },
        { weight: 700, style: "italic", url: asset("4") },
      ],
    },
    profiles: [
      {
        id: "default",
        label: "Default",
        theme: {
          preset: "default",
          foreground: "#d8dee9",
          background: "#0b0e14",
          cursor: "#ffffff",
          muted: "#738091",
          border: "#1d2430",
          palette: Array.from({ length: 16 }, () => "#010203"),
        },
        background: {
          kind: "solid",
          preset: "solid",
          shade: 0.9,
          color: "#0b0e14",
        },
      },
    ],
  };
}

class FakeStream extends EventTarget {
  public closed = false;
  public close(): void {
    this.closed = true;
  }
  public send(value: unknown): void {
    const event = new Event("appearance-catalog") as Event & { data: string };
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    this.dispatchEvent(event);
  }
}

describe("AppearanceClient", () => {
  it("uses the programmable v2 catalog routes", () => {
    expect(APPEARANCE_ENDPOINT).toBe("/api/v2/appearance/catalog");
    expect(APPEARANCE_EVENTS_ENDPOINT).toBe(
      "/api/v2/appearance/catalog/events",
    );
  });

  it("encodes Unicode and outer whitespace into a header-safe bearer", () => {
    const token = "  密码\n secret  ";
    expect(appearanceAuthorizationHeader(token)).toBe(
      `Bearer browser-tty.auth.${Buffer.from(token, "utf8").toString("base64url")}`,
    );
  });

  it("loads the catalog endpoint and deduplicates its SSE replay", async () => {
    const stream = new FakeStream();
    const applied: PublicAppearanceCatalog[] = [];
    const requests: string[] = [];
    let eventUrl = "";
    const platform: AppearanceClientPlatform = {
      baseUrl: "http://127.0.0.1:3000/",
      authenticate: async () => { requests.push("auth"); },
      fetch: async (input) => {
        requests.push(String(input));
        return new Response(JSON.stringify(catalog()), { status: 200 });
      },
      createEventStream: (url) => {
        eventUrl = url;
        return stream;
      },
    };
    const client = new AppearanceClient(async (value) => {
      applied.push(value);
      return true;
    }, () => {}, platform);
    await client.start();
    stream.send(catalog());
    await Promise.resolve();
    expect(requests).toEqual(["auth", APPEARANCE_ENDPOINT]);
    expect(eventUrl).toBe(APPEARANCE_EVENTS_ENDPOINT);
    expect(applied).toHaveLength(1);
    client.destroy();
    expect(stream.closed).toBe(true);
  });

  it("keeps listening after an invalid initial response", async () => {
    const stream = new FakeStream();
    const errors: unknown[] = [];
    const applied: PublicAppearanceCatalog[] = [];
    const client = new AppearanceClient(
      async (value) => {
        applied.push(value);
        return true;
      },
      (error) => errors.push(error),
      {
        baseUrl: "http://127.0.0.1:3000/",
        fetch: async () => new Response("{}", { status: 200 }),
        createEventStream: () => stream,
      },
    );
    await client.start();
    expect(errors).toHaveLength(1);
    stream.send(catalog());
    await Promise.resolve();
    await Promise.resolve();
    expect(applied).toHaveLength(1);
  });

  it("replays the accepted revision when it becomes latest during A-B-A", async () => {
    const stream = new FakeStream();
    const applied: string[] = [];
    let resolveMiddle!: (applied: boolean) => void;
    const middle = new Promise<boolean>((resolve) => {
      resolveMiddle = resolve;
    });
    const client = new AppearanceClient(
      async (value) => {
        applied.push(value.revision);
        return value.revision === "b".repeat(64) ? middle : true;
      },
      () => {},
      {
        baseUrl: "http://127.0.0.1:3000/",
        fetch: async () =>
          new Response(JSON.stringify(catalog("a".repeat(64))), { status: 200 }),
        createEventStream: () => stream,
      },
    );
    await client.start();

    stream.send(catalog("b".repeat(64)));
    await Promise.resolve();
    stream.send(catalog("a".repeat(64)));
    await Promise.resolve();
    await Promise.resolve();
    expect(applied).toEqual([
      "a".repeat(64),
      "b".repeat(64),
      "a".repeat(64),
    ]);

    resolveMiddle(true);
    await Promise.resolve();
    await Promise.resolve();
    stream.send(catalog("a".repeat(64)));
    await Promise.resolve();
    expect(applied).toHaveLength(3);
  });
});
