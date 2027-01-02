import { Clock, Effect } from "effect";

/** A point in time on both device clocks, to measure from with `millisBetween`. */
export interface Moment {
  readonly monotonicMillis: number;
  readonly wallMillis: number;
}

export const currentMoment: Effect.Effect<Moment> = Effect.Do.pipe(
  Effect.bind("nanos", () => Clock.monotonicTimeNanos),
  Effect.bind("wallMillis", () => Clock.currentTimeMillis),
  Effect.map(({ nanos, wallMillis }) => ({
    monotonicMillis: Number(nanos) / 1_000_000,
    wallMillis,
  }))
);

/**
 * How long passed between two moments of one app run, never too little: the
 * longer of what the two clocks say. No single clock the app can read on every
 * platform is enough. The monotonic one (`performance.now()`) ignores changes
 * of the device's time, but on Android, on iOS and in some browsers it stands
 * still while the device sleeps. The wall clock counts sleep, but can be changed.
 * So sleep counts, turning the clock back changes nothing, and turning it
 * forward can only end a wait early.
 */
export const millisBetween = (from: Moment, to: Moment) =>
  Math.max(
    to.monotonicMillis - from.monotonicMillis,
    to.wallMillis - from.wallMillis
  );
