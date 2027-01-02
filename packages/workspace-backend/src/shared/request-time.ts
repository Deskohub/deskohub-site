import {
  Clock,
  Context,
  Duration,
  Effect,
  Fiber,
  Option,
  Schedule,
} from "effect";

/**
 * How long after a customer's request came in its answer may still wait for
 * work. The shortest caller, a preview's website, gives up on a call after 25
 * seconds, so this leaves a few for the last reads and the way back.
 */
const requestTime = Duration.seconds(20);

const RequestStartedAt = Context.Reference<number | undefined>(
  "@deskohub-workspace/RequestStartedAt",
  { defaultValue: () => undefined }
);

/**
 * Starts the one clock of a customer's request. The outermost middleware of a
 * call starts it, before the session is looked up; one further in keeps the
 * clock that already runs.
 */
export const startRequestTime = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.flatMap(RequestStartedAt, (startedAt) =>
    startedAt === undefined
      ? Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.provideService(request, RequestStartedAt, now)
        )
      : request
  );

/** What the running request has left, and all of it outside a request. */
export const requestTimeLeft = Effect.gen(function* () {
  const startedAt = yield* RequestStartedAt;
  if (startedAt === undefined) return requestTime;
  const passed = (yield* Clock.currentTimeMillis) - startedAt;
  return Duration.millis(Math.max(0, Duration.toMillis(requestTime) - passed));
});

/**
 * Waits for `work` as long as the request has time left, and at least for
 * `atLeast`. The result is `None` when the wait ended first, and `work` is
 * not started when there is nothing to wait with.
 *
 * `work` is never interrupted, because waiting for what it then has to undo,
 * such as rolling back a transaction, can take longer than the request has.
 * It runs on, but Cloud Run takes the CPU away once the answer is sent, so it
 * can also stop anywhere. Pass only work that may: a read, or a message that
 * is queued under its own key. Work that holds a lock belongs to a worker.
 */
export const waitWithinRequest = <A, E, R>(
  work: Effect.Effect<A, E, R>,
  { atLeast = Duration.zero }: { readonly atLeast?: Duration.Duration } = {}
) =>
  Effect.gen(function* () {
    const wait = Duration.max(yield* requestTimeLeft, atLeast);
    if (!Duration.isPositive(wait)) return yield* Effect.succeedNone;
    const running = yield* Effect.forkDetach(work, {
      startImmediately: true,
    });
    return yield* Effect.timeoutOption(Fiber.join(running), wait);
    // Outside a request the wait is timed from here, so `work` can see it end.
  }).pipe(startRequestTime);

const readsWhileWaiting = Schedule.min([
  Schedule.exponential("250 millis", 1.5),
  Schedule.spaced("1 second"),
]);

/**
 * Reads what a worker is doing until `isDone`, and returns that last read.
 * The result is `None` when the request's time ended first.
 */
export const readUntilWithinRequest = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  isDone: (current: A) => boolean
) =>
  waitWithinRequest(
    Effect.zip(read, requestTimeLeft).pipe(
      Effect.repeat({
        schedule: readsWhileWaiting,
        // The reads end with the request's time, also once nobody waits.
        until: ([current, left]) => isDone(current) || Duration.isZero(left),
      })
    )
  ).pipe(
    Effect.map(
      Option.flatMap(([last]) =>
        isDone(last) ? Option.some(last) : Option.none()
      )
    )
  );
