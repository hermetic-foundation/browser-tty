import { describe, expect, it } from "vitest";
import type { PublicAppearanceSnapshot } from "../../shared/appearance-protocol.js";
import {
  AppearanceClient,
  type AppearanceClientPlatform,
} from "./appearance-client.js";

const revision = "a".repeat(64);
const asset = (id: string) =>
  `/api/v1/appearance/assets/${revision}/${id.repeat(32)}`;

function snapshot(nextRevision = revision): unknown {
  return {
    version: 1,
    revision: nextRevision,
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
      preset: "default",
      shade: 0.9,
      color: "#0b0e14",
    },
  };
}

class FakeStream extends EventTarget {
  public closed = false;
  public close(): void {
    this.closed = true;
  }
  public send(value: unknown): void {
    const event = new Event("appearance") as Event & { data: string };
    Object.defineProperty(event, "data", { value: JSON.stringify(value) });
    this.dispatchEvent(event);
  }
}

describe("AppearanceClient", () => {
  it("loads the initial snapshot and deduplicates its SSE replay", async () => {
    const stream = new FakeStream();
    const applied: PublicAppearanceSnapshot[] = [];
    const platform: AppearanceClientPlatform = {
      baseUrl: "http://127.0.0.1:3000/",
      fetch: async () => new Response(JSON.stringify(snapshot()), { status: 200 }),
      createEventStream: () => stream,
    };
    const client = new AppearanceClient(async (value) => {
      applied.push(value);
      return true;
    }, () => {}, platform);
    await client.start();
    stream.send(snapshot());
    await Promise.resolve();
    expect(applied).toHaveLength(1);
    client.destroy();
    expect(stream.closed).toBe(true);
  });

  it("keeps listening after an invalid initial response", async () => {
    const stream = new FakeStream();
    const errors: unknown[] = [];
    const applied: PublicAppearanceSnapshot[] = [];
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
    stream.send(snapshot());
    await Promise.resolve();
    await Promise.resolve();
    expect(applied).toHaveLength(1);
  });
});
