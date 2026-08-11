import { describe, expect, it } from "vitest";
import { readListenConfig } from "./config.js";

describe("readListenConfig", () => {
  it("binds locally on an OS-assigned port by default", () => {
    expect(readListenConfig({})).toEqual({
      host: "127.0.0.1",
      port: 0,
    });
  });

  it("accepts an explicit host and valid port", () => {
    expect(readListenConfig({ HOST: "0.0.0.0", PORT: "4173" })).toEqual({
      host: "0.0.0.0",
      port: 4173,
    });
  });

  it.each(["-1", "65536", "not-a-port"])(
    "falls back for invalid port %s",
    (port) => {
      expect(readListenConfig({ PORT: port }).port).toBe(0);
    },
  );
});
