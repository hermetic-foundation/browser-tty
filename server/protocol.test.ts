import { describe, expect, it } from "vitest";
import {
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

  it.each([
    '{"type":"resize","cols":1,"rows":24}',
    '{"type":"resize","cols":501,"rows":24}',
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
