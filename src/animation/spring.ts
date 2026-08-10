/** A scalar spring sample. Positions may be fractional row coordinates. */
export interface SpringState {
  readonly position: number;
  readonly target: number;
  readonly velocity: number;
}

/**
 * Tuning for a critically damped spring.
 *
 * `angularFrequency` is expressed in radians per second. Higher values settle
 * faster. The epsilon values define when a sample is snapped exactly to its
 * target, preventing an animation loop from running forever on tiny values.
 */
export interface SpringOptions {
  readonly angularFrequency: number;
  readonly positionEpsilon: number;
  readonly velocityEpsilon: number;
  readonly reducedMotion: boolean;
}

export const DEFAULT_SPRING_OPTIONS: Readonly<SpringOptions> = Object.freeze({
  angularFrequency: 18,
  positionEpsilon: 0.001,
  velocityEpsilon: 0.001,
  reducedMotion: false,
});

export type SpringOverrides = Partial<SpringOptions>;

/** Change only the target, retaining the current position and momentum. */
export function retargetSpring(
  state: SpringState,
  target: number,
): SpringState {
  assertFinite("target", target);
  assertSpringState(state);

  return {
    position: state.position,
    target,
    velocity: state.velocity,
  };
}

/** Return whether a spring is within both of its configured settle thresholds. */
export function isSpringSettled(
  state: SpringState,
  overrides: SpringOverrides = {},
): boolean {
  assertSpringState(state);
  const options = resolveOptions(overrides);

  return (
    Math.abs(state.position - state.target) <= options.positionEpsilon &&
    Math.abs(state.velocity) <= options.velocityEpsilon
  );
}

/**
 * Advance a critically damped spring by an exact amount of elapsed time.
 *
 * This is the closed-form solution for a constant target, not an Euler
 * approximation. Consequently it is stable for variable frame intervals and
 * one large step agrees with any partition of the same interval (apart from
 * floating-point rounding and optional settle snapping).
 */
export function stepSpring(
  state: SpringState,
  deltaSeconds: number,
  overrides: SpringOverrides = {},
): SpringState {
  assertSpringState(state);
  assertFinite("deltaSeconds", deltaSeconds);
  if (deltaSeconds < 0) {
    throw new RangeError("deltaSeconds must be non-negative");
  }

  const options = resolveOptions(overrides);
  if (options.reducedMotion) {
    return settledAt(state.target);
  }

  const displacement = state.position - state.target;
  const coefficient =
    state.velocity + options.angularFrequency * displacement;
  const decay = Math.exp(-options.angularFrequency * deltaSeconds);
  const nextPosition =
    state.target + (displacement + coefficient * deltaSeconds) * decay;
  const nextVelocity =
    (state.velocity -
      options.angularFrequency * coefficient * deltaSeconds) *
    decay;

  const next: SpringState = {
    position: nextPosition,
    target: state.target,
    velocity: nextVelocity,
  };

  return isWithinThresholds(next, options) ? settledAt(state.target) : next;
}

function resolveOptions(overrides: SpringOverrides): SpringOptions {
  const options: SpringOptions = {
    ...DEFAULT_SPRING_OPTIONS,
    ...overrides,
  };

  assertFinite("angularFrequency", options.angularFrequency);
  if (options.angularFrequency <= 0) {
    throw new RangeError("angularFrequency must be greater than zero");
  }

  assertFinite("positionEpsilon", options.positionEpsilon);
  assertFinite("velocityEpsilon", options.velocityEpsilon);
  if (options.positionEpsilon < 0 || options.velocityEpsilon < 0) {
    throw new RangeError("spring settle thresholds must be non-negative");
  }

  return options;
}

function isWithinThresholds(
  state: SpringState,
  options: SpringOptions,
): boolean {
  return (
    Math.abs(state.position - state.target) <= options.positionEpsilon &&
    Math.abs(state.velocity) <= options.velocityEpsilon
  );
}

function settledAt(target: number): SpringState {
  return { position: target, target, velocity: 0 };
}

function assertSpringState(state: SpringState): void {
  assertFinite("position", state.position);
  assertFinite("target", state.target);
  assertFinite("velocity", state.velocity);
}

function assertFinite(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be finite`);
  }
}
