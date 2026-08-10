import { describe, expect, it } from "vitest";

import {
  clipRowToRegion,
  createRowMotion,
  regionPixelBounds,
  retargetRow,
  rowRegion,
  stepRow,
} from "./rows.ts";

describe("row motion", () => {
  it("retargets without losing fractional position or momentum", () => {
    const region = rowRegion(2, 8);
    const firstTarget = retargetRow(createRowMotion("row-4", 4, region), 3);
    const moving = stepRow(firstTarget, 1 / 60, {
      angularFrequency: 16,
      positionEpsilon: 0,
      velocityEpsilon: 0,
    });
    const nextRegion = rowRegion(1, 7);
    const retargeted = retargetRow(moving, 2, {
      phase: "exiting",
      region: nextRegion,
    });

    expect(retargeted.y).toBe(moving.y);
    expect(retargeted.velocity).toBe(moving.velocity);
    expect(retargeted.targetY).toBe(2);
    expect(retargeted.phase).toBe("exiting");
    expect(retargeted.region).toBe(nextRegion);
  });

  it("uses the reduced-motion spring path for rows", () => {
    const row = retargetRow(
      createRowMotion("row-2", 2, rowRegion(0, 5)),
      1,
    );

    expect(stepRow(row, 0, { reducedMotion: true })).toMatchObject({
      targetY: 1,
      velocity: 0,
      y: 1,
    });
  });
});

describe("row-region clipping", () => {
  it("expresses half-open region bounds in pixels", () => {
    expect(regionPixelBounds(rowRegion(2, 6), 18)).toEqual({
      bottom: 108,
      height: 72,
      top: 36,
    });
  });

  it("clips fractional rows at either changed scroll-region edge", () => {
    const region = rowRegion(2, 6);

    expect(clipRowToRegion(1.75, region, 20)).toEqual({
      insetBottom: 0,
      insetTop: 5,
      visible: true,
      visibleHeight: 15,
    });
    expect(clipRowToRegion(5.4, region, 20)).toEqual({
      insetBottom: 8,
      insetTop: 0,
      visible: true,
      visibleHeight: 12,
    });
    expect(clipRowToRegion(6, region, 20)).toEqual({
      insetBottom: 20,
      insetTop: 0,
      visible: false,
      visibleHeight: 0,
    });
  });
});
