import { describe, expect, it } from "vitest";
import { rowRegion } from "../animation/index.js";
import { SnapshotMailbox } from "./snapshot-mailbox.js";
import type { TerminalSnapshot } from "./snapshot.js";

describe("animation-frame snapshot mailbox", () => {
  it("retains only the newest update when thousands arrive before a frame", () => {
    const mailbox = new SnapshotMailbox();

    for (let index = 0; index < 10_000; index += 1) {
      mailbox.replace(snapshot(index));
      expect(mailbox.size).toBe(1);
    }

    expect(mailbox.take()?.snapshot.scrollbackOffset).toBe(9_999);
    expect(mailbox.size).toBe(0);
    expect(mailbox.take()).toBeUndefined();
  });

  it("can discard a pending full-grid snapshot during teardown", () => {
    const mailbox = new SnapshotMailbox();
    mailbox.replace(snapshot(1));

    mailbox.clear();

    expect(mailbox.size).toBe(0);
  });

  it("coalesces exact same-region scrolls without retaining snapshots", () => {
    const mailbox = new SnapshotMailbox();
    const region = rowRegion(0, 6);

    mailbox.replace(snapshot(1), { deltaRows: 1, region });
    mailbox.replace(snapshot(2), { deltaRows: 2, region });

    expect(mailbox.size).toBe(1);
    expect(mailbox.take()).toMatchObject({
      reset: false,
      shift: { deltaRows: 3, region },
      snapshot: { scrollbackOffset: 2 },
    });
  });

  it("requests a snap when queued motion replaces a whole region", () => {
    const mailbox = new SnapshotMailbox();
    const region = rowRegion(0, 2);

    mailbox.replace(snapshot(1), { deltaRows: 1, region });
    mailbox.replace(snapshot(2), { deltaRows: 1, region });

    expect(mailbox.take()).toMatchObject({ reset: true, shift: null });
  });
});

function snapshot(scrollbackOffset: number): TerminalSnapshot {
  return {
    cols: 2,
    cursor: { col: 0, row: 0, visible: false },
    rows: 6,
    scrollbackCount: scrollbackOffset,
    scrollbackOffset,
    usingAltScreen: false,
    viewport: [],
  };
}
