import { describe, expect, it } from "vitest";

import {
  isSpringSettled,
  retargetSpring,
  stepSpring,
  type SpringState,
} from "./spring.ts";

const exactOptions = {
  angularFrequency: 14,
  positionEpsilon: 0,
  velocityEpsilon: 0,
};

describe("stepSpring", () => {
  it("produces fractional intermediate row positions", () => {
    const next = stepSpring(
      { position: 4, target: 3, velocity: 0 },
      1 / 60,
      exactOptions,
    );

    expect(next.position).toBeGreaterThan(3);
    expect(next.position).toBeLessThan(4);
    expect(Number.isInteger(next.position)).toBe(false);
    expect(next.velocity).toBeLessThan(0);
  });

  it("converges monotonically without overshooting from rest", () => {
    let state: SpringState = { position: 0, target: 8, velocity: 0 };
    let priorPosition = state.position;

    for (let frame = 0; frame < 240; frame += 1) {
      state = stepSpring(state, 1 / 120, exactOptions);
      expect(state.position).toBeGreaterThanOrEqual(priorPosition);
      expect(state.position).toBeLessThanOrEqual(state.target);
      priorPosition = state.position;
    }

    expect(state.position).toBeCloseTo(8, 9);
  });

  it("is invariant to variable frame partitioning", () => {
    const initial: SpringState = {
      position: 5.25,
      target: -2,
      velocity: 3.5,
    };
    const oneStep = stepSpring(initial, 0.137, exactOptions);
    const intervals = [0.004, 0.019, 0.008, 0.033, 0.011, 0.062];
    const partitioned = intervals.reduce(
      (state, interval) => stepSpring(state, interval, exactOptions),
      initial,
    );

    expect(intervals.reduce((total, value) => total + value, 0)).toBeCloseTo(
      0.137,
      12,
    );
    expect(partitioned.position).toBeCloseTo(oneStep.position, 12);
    expect(partitioned.velocity).toBeCloseTo(oneStep.velocity, 12);
  });

  it("snaps exactly to the target at settle thresholds", () => {
    let state: SpringState = { position: 0, target: 1, velocity: 0 };

    for (let frame = 0; frame < 600 && !isSpringSettled(state); frame += 1) {
      state = stepSpring(state, 1 / 60);
    }

    expect(state).toEqual({ position: 1, target: 1, velocity: 0 });
    expect(stepSpring(state, 1 / 60)).toEqual(state);
  });

  it("preserves position and velocity across a rapid retarget", () => {
    const moving = stepSpring(
      { position: 5, target: 0, velocity: 0 },
      1 / 30,
      exactOptions,
    );
    const redirected = retargetSpring(moving, 9);

    expect(redirected.position).toBe(moving.position);
    expect(redirected.velocity).toBe(moving.velocity);
    expect(redirected.target).toBe(9);

    const next = stepSpring(redirected, 1 / 240, exactOptions);
    expect(Math.abs(next.position - redirected.position)).toBeLessThan(0.1);
    expect(next.position).not.toBe(redirected.target);
  });

  it("snaps immediately when reduced motion is requested", () => {
    expect(
      stepSpring(
        { position: 12.5, target: 3, velocity: -7 },
        1 / 120,
        { reducedMotion: true },
      ),
    ).toEqual({ position: 3, target: 3, velocity: 0 });
  });
});
