import { Clock, Effect, Layer } from "effect";

const nanosPerMilli = 1_000_000;

const performanceEpochMillis = () => performance.timeOrigin + performance.now();

const performanceTimeMillis = () => Math.floor(performanceEpochMillis());

const performanceTimeNanos = () =>
  BigInt(Math.round(performanceEpochMillis() * nanosPerMilli));

const workspaceClock = (prerender: boolean) =>
  Layer.effect(
    Clock.Clock,
    Clock.clockWith((clock) =>
      Effect.succeed<Clock.Clock>({
        currentTimeMillisUnsafe: prerender
          ? performanceTimeMillis
          : () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: prerender
          ? Effect.sync(performanceTimeMillis)
          : clock.currentTimeMillis,
        currentTimeNanosUnsafe: performanceTimeNanos,
        currentTimeNanos: Effect.sync(performanceTimeNanos),
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration),
      })
    )
  );

/** Uses the performance timeline for span timestamps. */
export const WorkspaceClockLive = workspaceClock(false);

/** Also uses the performance timeline for millisecond reads during prerender. */
export const WorkspacePrerenderClockLive = workspaceClock(true);
