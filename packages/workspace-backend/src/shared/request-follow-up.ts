import { Cause, Clock, Duration, Effect } from "effect";

/**
 * How long after a customer's request started its follow-up work may still
 * run: delivering what was just paid, or settling what was just recorded.
 * The shortest caller, a preview's website, gives up on a call after 25
 * seconds. Counting from the start keeps a slow payment check and the
 * follow-up behind it within that one limit.
 */
const requestFollowUpLimit = Duration.seconds(20);

/**
 * Starts the clock of one request. The answer bounds a follow-up by what is
 * left of {@link requestFollowUpLimit}, and fails it with a `TimeoutError`
 * without starting it when nothing is. A queue or a schedule must finish what
 * it leaves.
 */
export const startRequestFollowUp = Effect.map(
  Clock.currentTimeMillis,
  (startedAt) =>
    <A, E, R>(
      followUp: Effect.Effect<A, E, R>
    ): Effect.Effect<A, E | Cause.TimeoutError, R> =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        const left = startedAt + Duration.toMillis(requestFollowUpLimit) - now;
        return left > 0
          ? Effect.timeout(followUp, left)
          : Effect.fail(new Cause.TimeoutError());
      })
);

export type RequestFollowUp = Effect.Success<typeof startRequestFollowUp>;
