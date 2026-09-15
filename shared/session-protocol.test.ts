import { describe, expect, it } from "vitest";
import { decodeSequencedBytes, encodeSequencedBytes, sessionResumeCapability } from "./session-protocol.js";

describe("session resume protocol header", () => {
  it("accepts exactly one valid resume capability", () => {
    const capability = "A".repeat(43);
    expect(sessionResumeCapability(`browser-tty, browser-tty.resume.${capability}`)).toBe(capability);
    expect(sessionResumeCapability(`browser-tty.resume.${capability}, browser-tty.resume.${capability}`)).toBeNull();
    expect(sessionResumeCapability("browser-tty.resume.invalid")).toBeNull();
    expect(sessionResumeCapability([`browser-tty.resume.${capability}`])).toBeNull();
    expect(sessionResumeCapability(undefined)).toBeNull();
  });
});

describe("sequenced terminal bytes", () => {
  it("round trips safe integer offsets without copying the payload contract", () => {
    const framed = encodeSequencedBytes(4_294_967_300, Uint8Array.of(0, 1, 255));
    const decoded = decodeSequencedBytes(framed);
    expect(decoded?.sequence).toBe(4_294_967_300);
    expect(decoded?.payload).toEqual(Uint8Array.of(0, 1, 255));
  });

  it("rejects truncated frames and unsafe sequences", () => {
    expect(decodeSequencedBytes(new Uint8Array(7))).toBeNull();
    const unsafe = new Uint8Array(8);
    new DataView(unsafe.buffer).setBigUint64(0, BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    expect(decodeSequencedBytes(unsafe)).toBeNull();
  });
});
