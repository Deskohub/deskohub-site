import { expect, test } from "bun:test";
import { noRecoveryNeeded } from "@deskohub/workspace-backend/db/recovery-need";
import {
  configuredWriteWake,
  writesRows,
} from "@deskohub/workspace-backend/db/recovery-wake";
import {
  recoveryWake,
  wakeBucket,
} from "@deskohub/workspace-backend/shared/backend/queue/recovery-wake";
import {
  consumeRecoveryWake,
  type RecoveryJob,
} from "@deskohub/workspace-backend/workers/recovery-wake";
import { ConfigProvider, Effect } from "effect";
import { makeMemoryQueue, unavailableQueue } from "./memory-queue.test-utils";

const delivery = {
  topic: recoveryWake.topic,
  messageId: "test",
  deliveryCount: 1,
  payload: { version: 1, dueBucket: 1, generation: 4 },
};

test("a failed job cannot suppress later work, and runs finish before the earliest successor is chosen", async () => {
  const queue = makeMemoryQueue();
  const events: string[] = [];
  const now = Date.now();
  const job = (name: string, minutes: number): RecoveryJob => ({
    name,
    run: Effect.sync(() => events.push(name)),
    nextNeed: () =>
      Effect.sync(() => {
        events.push(`read ${name}`);
        return { outstanding: 1, agedOut: 0, due: now + minutes * 60_000 };
      }),
  });
  const consume = consumeRecoveryWake([
    { ...job("first", 10), run: Effect.die("broken") },
    job("second", 5),
  ]);
  const attempt = consume(delivery, "durable");
  expect(
    await Effect.runPromise(attempt.pipe(Effect.provide(queue.layer)))
  ).toEqual({ _tag: "Handled" });
  expect(events).toEqual(["second", "read first", "read second"]);
  expect(queue.published()).toHaveLength(1);
  const dueBucket = wakeBucket(now, now + 5 * 60_000);
  expect(queue.published()[0]).toMatchObject({
    message: { version: 1, dueBucket, generation: 5 },
    options: { idempotencyKey: `recovery-wake:${dueBucket}` },
  });
  await Effect.runPromise(attempt.pipe(Effect.provide(queue.layer)));
  expect(queue.published()).toHaveLength(1);
  expect(
    await Effect.runPromise(attempt.pipe(Effect.provide(unavailableQueue())))
  ).toMatchObject({ _tag: "Failed", action: { _tag: "RetryDefault" } });
});

test("unknown versions are acknowledged without running, failed reads retry, no need stops", async () => {
  const queue = makeMemoryQueue();
  let runs = 0;
  const job = {
    name: "one",
    run: Effect.sync(() => runs++),
    nextNeed: () => Effect.succeed(noRecoveryNeeded),
  };
  const run = (jobs: readonly RecoveryJob[], payload = delivery.payload) =>
    Effect.runPromise(
      consumeRecoveryWake(jobs)({ ...delivery, payload }, "durable").pipe(
        Effect.provide(queue.layer)
      )
    );
  expect((await run([job], { ...delivery.payload, version: 0 }))._tag).toBe(
    "Invalid"
  );
  expect(runs).toBe(0);
  expect((await run([job]))._tag).toBe("Handled");
  expect(
    (await run([{ ...job, nextNeed: () => Effect.fail("unavailable") }]))._tag
  ).toBe("Failed");
  expect(queue.published()).toEqual([]);
});

test("names stay in the future and inside the 30 day horizon", () => {
  const now = Date.parse("2026-12-01T10:00:59Z");
  expect(wakeBucket(now, now - 1)).toBeGreaterThan(now);
  expect(wakeBucket(now, Number.MAX_SAFE_INTEGER) - now).toBeLessThanOrEqual(
    30 * 86400000
  );
});
test("comments, strings and lock clauses are reads; writable CTEs arm", () => {
  for (const sql of [
    "select 'insert', \"update\", $text$delete$text$ -- merge",
    "with x as (select 1 for update) select 1 for no key /*test*/ update",
  ])
    expect(writesRows(sql)).toBe(false);
  for (const sql of [
    "/*start*/ with x as (delete from t returning id) select * from x",
    "with x as (select 1 for update) update t set v=1",
    "insert into t values(1)",
    "MERGE INTO t",
    "with source as (select key from key) update t set v=1",
  ])
    expect(writesRows(sql)).toBe(true);
});
test("the configured production project installs a hook", async () => {
  const provider = ConfigProvider.fromUnknown({
    WORKSPACE_DEPLOYMENT_STAGE: "production",
    WORKSPACE_TASKS_PROJECT_ID: "deskohub-workspace-production",
  });
  expect(
    await Effect.runPromise(
      configuredWriteWake.pipe(Effect.provide(ConfigProvider.layer(provider)))
    )
  ).toBeDefined();
});
test.each(["preview", "sandbox", "development", undefined])(
  "no write hook outside production (%s)",
  async (stage) => {
    expect(
      await Effect.runPromise(
        configuredWriteWake.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                WORKSPACE_DEPLOYMENT_STAGE: stage,
                WORKSPACE_TASKS_PROJECT_ID: "deskohub-workspace-production",
              })
            )
          )
        )
      )
    ).toBeUndefined();
  }
);
