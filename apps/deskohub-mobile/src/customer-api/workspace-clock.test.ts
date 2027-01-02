import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { WorkspaceClock } from "./workspace-clock";

const serverNow = Date.parse("2026-11-20T09:00:00.000Z");
const minute = 60_000;

/** An answer that holds an order for ten more minutes. */
const held = {
  holdExpiresAt: new Date(serverNow + 10 * minute).toISOString(),
  holdRemainingSeconds: 600,
};

const withClock = <A>(
  use: (clock: typeof WorkspaceClock.Service) => Effect.Effect<A>
) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(WorkspaceClock), use).pipe(
      Effect.provide(
        WorkspaceClock.Default.pipe(Layer.provideMerge(TestClock.layer()))
      )
    )
  );

test.each([
  ["right", 0],
  ["an hour slow", -60],
  ["an hour fast", 60],
] as const)(
  "tells the Workspace's time on a device whose clock is %s",
  async (_, minutes) => {
    const times = await withClock((clock) =>
      TestClock.setTime(serverNow + minutes * minute).pipe(
        Effect.andThen(clock.learn(held)),
        Effect.andThen(TestClock.adjust("4 minutes")),
        Effect.andThen(clock.now)
      )
    );
    expect(times).toBe(serverNow + 4 * minute);
  }
);

test("the device's own clock counts until an answer tells the time", async () => {
  const times = await withClock((clock) =>
    TestClock.setTime(serverNow).pipe(
      Effect.andThen(clock.learn({ status: "paid" })),
      Effect.andThen(clock.learn({ holdExpiresAt: held.holdExpiresAt })),
      Effect.andThen(clock.now)
    )
  );
  expect(times).toBe(serverNow);
});

test("an answer that holds nothing keeps the time the last one told", async () => {
  const times = await withClock((clock) =>
    TestClock.setTime(serverNow - 60 * minute).pipe(
      Effect.andThen(clock.learn(held)),
      Effect.andThen(clock.learn({ status: "paid" })),
      Effect.andThen(clock.now)
    )
  );
  expect(times).toBe(serverNow);
});

test("a hold already over tells the time past its end", async () => {
  const times = await withClock((clock) =>
    clock
      .learn({ ...held, holdRemainingSeconds: -30 })
      .pipe(Effect.andThen(clock.now))
  );
  expect(times).toBe(serverNow + 10 * minute + 30_000);
});
