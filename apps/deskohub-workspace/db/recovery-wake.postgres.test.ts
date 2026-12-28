import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { noRecoveryNeeded } from "@deskohub/workspace-backend/db/recovery-need";
import {
  makeWriteWake,
  withoutRecoveryWake,
} from "@deskohub/workspace-backend/db/recovery-wake";
import { requestBudgetSpends } from "@deskohub/workspace-backend/db/schema";
import { consumeRecoveryWake } from "@deskohub/workspace-backend/workers/recovery-wake";
import { Duration, Effect, Layer, Stream } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { makeMemoryQueue } from "@/shared/backend/queue/memory-queue.test-utils";
import {
  QueueMessageSendError,
  type QueuePublication,
} from "@/shared/backend/queue/queue-publisher";
import { RequestBudget } from "@/shared/backend/request-budget/request-budget.service";
import {
  makeDatabaseClient,
  openDatabasePool,
} from "@/shared/testing/workspace-database-pool.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const database = await createWorkspacePostgresSuiteDatabase("wake_write");
afterAll(() => database?.close());

describe.skipIf(!database)(
  "write wake on a second PostgreSQL connection",
  () => {
    if (!database) return;
    const { pool } = database;
    const visible = async () =>
      (await pool.query("select id from request_budget_spends")).rowCount;
    beforeEach(async () => {
      await pool.query("truncate request_budget_spends");
    });
    const run = async (
      testBody: (
        client: Awaited<ReturnType<typeof openClient>>
      ) => Promise<void>,
      failures = 0
    ) => {
      const client = await openClient(failures);
      try {
        await testBody(client);
      } finally {
        await client.close();
      }
    };
    const openClient = async (failures: number) => {
      const attempts: QueuePublication[] = [];
      const atAcceptance: number[] = [];
      let now = Date.now();
      const writeWake = makeWriteWake(
        {
          publish: (task) =>
            Effect.gen(function* () {
              attempts.push(task);
              atAcceptance.push((yield* Effect.promise(visible)) ?? -1);
              if (failures === Infinity) return yield* Effect.never;
              if (attempts.length <= failures)
                return yield* new QueueMessageSendError({ topic: task.topic });
              return "published" as const;
            }),
        },
        Effect.sync(() => now)
      );
      const connectionString = pool.options.connectionString;
      if (!connectionString) throw new Error("Missing test database URL");
      const native = await openDatabasePool({
        connectionString,
        maxConnections: 2,
        writeWake,
      });
      const client = await Effect.runPromise(makeDatabaseClient(native));
      const service = WorkspaceDatabase.make(client);
      const insert = service.db
        .insert(requestBudgetSpends)
        .values({ budgetKey: "demo", spentAt: Temporal.Now.instant() });
      return {
        service,
        advance: Effect.sync(() => {
          now += 180_000;
        }),
        insert,
        attempts,
        atAcceptance,
        sql: client.$client,
        unsafe: client.$client.unsafe,
        close: native.close,
      };
    };

    test("a crash at COMMIT needs no later publisher, even for the first write in a savepoint", async () => {
      await run(
        async ({
          service: { transaction },
          insert,
          atAcceptance,
          attempts,
        }) => {
          await Effect.runPromise(
            transaction(transaction(insert).pipe(Effect.andThen(insert)))
          );
          expect(atAcceptance).toEqual([0]);
          expect(await visible()).toBe(2);
          expect(attempts[0]?.message).toMatchObject({
            version: 1,
            generation: 0,
          });
          expect(attempts[0]?.options.delaySeconds).toBeGreaterThan(89);
          await Effect.runPromise(insert);
          expect(attempts.length).toBe(1);
        }
      );
    });
    test("a long transaction arms again before commit when the original task can already have run", async () => {
      await run(
        async ({ service, insert, advance, atAcceptance, attempts }) => {
          await Effect.runPromise(
            service.transaction(insert.pipe(Effect.andThen(advance)))
          );
          expect(atAcceptance).toEqual([0, 0]);
          expect(attempts[0]?.options.idempotencyKey).not.toEqual(
            attempts[1]?.options.idempotencyKey
          );
        }
      );
    });
    test("direct unsafe and writable CTEs also wait for acceptance", async () => {
      await run(async ({ unsafe, atAcceptance }) => {
        await Effect.runPromise(
          unsafe(
            "with wrote as (insert into request_budget_spends (budget_key,spent_at) values ('unsafe',now()) returning id) select id from wrote"
          )
        );
        expect(atAcceptance).toEqual([0]);
        expect(await visible()).toBe(1);
      });
    });
    test("tagged writes also arm before commit", async () => {
      await run(async ({ sql, atAcceptance }) => {
        await Effect.runPromise(
          sql`insert into request_budget_spends (budget_key,spent_at) values (${"tagged"},now())`
        );
        expect(atAcceptance).toEqual([0]);
        expect(await visible()).toBe(1);
      });
    });
    test("streamed writes finish before returning rows", async () => {
      await run(async ({ unsafe, atAcceptance }) => {
        const rows = await Effect.runPromise(
          Stream.runCollect(
            unsafe(
              "insert into request_budget_spends (budget_key,spent_at) values ('stream',now()) returning id"
            ).stream
          )
        );
        expect(rows).toHaveLength(1);
        expect(atAcceptance).toEqual([0]);
        expect(await visible()).toBe(1);
      });
    });
    test("a failed publish retries after commit, even if the retry fails", async () => {
      await run(async ({ insert, atAcceptance }) => {
        await Effect.runPromise(insert);
        expect(atAcceptance).toEqual([0, 1]);
        expect(await visible()).toBe(1);
      }, 2);
    });
    test("a stalled publisher times out on both sides of COMMIT and cannot prevent the write", async () => {
      await run(async ({ insert, atAcceptance }) => {
        await Effect.runPromise(insert);
        expect(atAcceptance).toEqual([0, 1]);
        expect(await visible()).toBe(1);
      }, Infinity);
    }, 10000);
    test("rollback can leave only an empty wake", async () => {
      await run(async ({ service, insert, attempts }) => {
        const result = await Effect.runPromise(
          service
            .transaction(insert.pipe(Effect.andThen(Effect.fail("abort"))))
            .pipe(Effect.result)
        );
        expect(result._tag).toBe("Failure");
        expect(attempts).toHaveLength(1);
        expect(await visible()).toBe(0);
      });
    });
    test("locked reads, pure budgets and a sweep writing through a shared service stay silent", async () => {
      await run(async ({ service, unsafe, insert, attempts }) => {
        await Effect.runPromise(
          service.transaction(
            unsafe(
              "select 'delete', $$insert$$ from request_budget_spends /* update */ for no key update"
            )
          )
        );
        await Effect.runPromise(
          Effect.flatMap(RequestBudget, (budget) =>
            budget.spend({ key: "demo", limit: 2, window: Duration.minutes(1) })
          ).pipe(
            Effect.provide(
              RequestBudget.Default.pipe(
                Layer.provide(Layer.succeed(WorkspaceDatabase, service))
              )
            )
          )
        );
        await Effect.runPromise(
          service.transaction(insert).pipe(withoutRecoveryWake)
        );
        const queue = makeMemoryQueue();
        const consume = consumeRecoveryWake([
          {
            name: "write",
            run: insert,
            nextNeed: () => Effect.succeed(noRecoveryNeeded),
          },
        ]);
        const outcome = await Effect.runPromise(
          consume(
            {
              payload: { version: 1, dueBucket: 1, generation: 0 },
              topic: "workspace-recovery-wake",
              messageId: "test",
              deliveryCount: 1,
            },
            "durable"
          ).pipe(Effect.provide(queue.layer))
        );
        expect(outcome._tag).toBe("Handled");
        expect(await visible()).toBe(3);
        expect(attempts).toEqual([]);
        expect(queue.published()).toEqual([]);
      });
    });
  }
);
