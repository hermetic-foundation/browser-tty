import { describe, expect, it } from "vitest";
import {
  parseInitialTerminalSize,
  parseClientControl,
  serializeServerControl,
} from "./protocol.js";

describe("parseClientControl", () => {
  it("accepts a resize within the supported bounds", () => {
    expect(
      parseClientControl('{"type":"resize","cols":132,"rows":43}'),
    ).toEqual({
      ok: true,
      control: { type: "resize", cols: 132, rows: 43 },
    });
  });

  it("accepts a bounded output acknowledgement", () => {
    expect(parseClientControl('{"type":"output-ack","bytes":65536}')).toEqual({
      ok: true,
      control: { type: "output-ack", bytes: 65_536 },
    });
  });

  it.each([
    '{"type":"resize","cols":1,"rows":24}',
    '{"type":"resize","cols":257,"rows":24}',
    '{"type":"resize","cols":80,"rows":1}',
    '{"type":"resize","cols":80,"rows":201}',
    '{"type":"resize","cols":80.5,"rows":24}',
    '{"type":"resize","cols":"80","rows":24}',
  ])("rejects an invalid resize: %s", (message) => {
    expect(parseClientControl(message)).toMatchObject({ ok: false });
  });

  it.each(["not json", "null", "[]", '{"type":"ping"}'])(
    "rejects an unsupported control message: %s",
    (message) => {
      expect(parseClientControl(message)).toMatchObject({ ok: false });
    },
  );

  it.each([
    '{"type":"output-ack","bytes":0}',
    '{"type":"output-ack","bytes":1.5}',
    '{"type":"output-ack","bytes":16777217}',
  ])("rejects an invalid output acknowledgement: %s", (message) => {
    expect(parseClientControl(message)).toMatchObject({ ok: false });
  });
});

describe("parseInitialTerminalSize", () => {
  it("accepts a complete size within the core limits", () => {
    expect(parseInitialTerminalSize(new URLSearchParams("cols=256&rows=80"))).toEqual({
      cols: 256,
      rows: 80,
    });
  });

  it.each([
    "",
    "cols=80",
    "rows=24",
    "cols=1&rows=24",
    "cols=257&rows=24",
    "cols=80.5&rows=24",
    "cols=80&rows=201",
  ])("rejects missing or invalid startup dimensions: %s", (query) => {
    expect(parseInitialTerminalSize(new URLSearchParams(query))).toBeNull();
  });
});

describe("serializeServerControl", () => {
  it("serializes controls as compact JSON text", () => {
    expect(
      serializeServerControl({
        type: "ready",
        pid: 42,
        shell: "/bin/sh",
        cols: 80,
        rows: 24,
      }),
    ).toBe(
      '{"type":"ready","pid":42,"shell":"/bin/sh","cols":80,"rows":24}',
    );
  });
});
