import { Clock, Effect, Fiber, Latch } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";

/** Runs an Effect with the clock fixed at an instant. */
export const atInstant =
  (instant: Temporal.Instant) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    TestClock.setTime(instant.epochMilliseconds).pipe(
      Effect.andThen(effect),
      Effect.provide(TestClock.layer())
    );

/**
 * Runs `effect` on a TestClock that advances in steps far shorter than any
 * request timeout until the effect finishes, so sleeps and retry backoff
 * elapse instantly. Only for stubs that answer without real-time delays: a
 * stub that waits on a real timer would hit its request timeout.
 */
export const withInstantSleeps = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    while (fiber.pollUnsafe() === undefined) {
      yield* TestClock.adjust("10 millis");
    }
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()));

/**
 * Advances a TestClock only while no real `fetch` exchange is in flight, so
 * retry sleeps elapse at once without letting a request's virtual-time timeout
 * expire while a loopback socket is still working.
 */
export const withInstantSleepsAroundFetch = <A, E, R>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    let inFlight = 0;
    const idle = Latch.makeUnsafe(true);
    const trackedFetch: typeof globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        inFlight += 1;
        idle.closeUnsafe();
        try {
          const response = await globalThis.fetch(input, init);
          const body =
            response.body === null ? null : await response.arrayBuffer();
          return new Response(body && body.byteLength > 0 ? body : null, {
            headers: response.headers,
            status: response.status,
            statusText: response.statusText,
          });
        } finally {
          inFlight -= 1;
          if (inFlight === 0) idle.openUnsafe();
        }
      },
      { preconnect: globalThis.fetch.preconnect }
    );

    yield* TestClock.adjust(0);
    const fiber = yield* Effect.forkChild(
      effect.pipe(Effect.provideService(FetchHttpClient.Fetch, trackedFetch))
    );
    while (fiber.pollUnsafe() === undefined) {
      yield* idle.await;
      yield* Effect.yieldNow;
      if (inFlight > 0 || fiber.pollUnsafe() !== undefined) continue;
      yield* TestClock.adjust("10 millis");
    }
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()));

/**
 * Runs `effect` counting its reads of the wall-clock time, which Next.js
 * rejects as `Date.now()` while prerendering a route with request-time
 * content. Monotonic time and sleeps pass through uncounted.
 */
export const countWallClockReads = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const clock = yield* Clock.clockWith(Effect.succeed);
    let wallClockReads = 0;
    const currentTimeMillisUnsafe = () => {
      wallClockReads += 1;
      return clock.currentTimeMillisUnsafe();
    };
    const value = yield* effect.pipe(
      Effect.provideService(Clock.Clock, {
        currentTimeMillisUnsafe,
        currentTimeMillis: Effect.sync(currentTimeMillisUnsafe),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration),
      })
    );
    return { value, wallClockReads };
  });
