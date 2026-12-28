import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  CliSessionId,
  digestCliAuthenticationSecret,
  makeCliAuthenticationSecret,
} from "@deskohub/workspace-admin-api";
import { noRecoveryNeeded } from "@deskohub/workspace-backend/db/recovery-need";
import {
  makeWriteWake,
  withoutRecoveryWake,
} from "@deskohub/workspace-backend/db/recovery-wake";
import {
  cliSessions,
  requestBudgetSpends,
} from "@deskohub/workspace-backend/db/schema";
import { CliAuthentication } from "@deskohub/workspace-backend/features/admin-cli/cli-authentication.service";
import { AdministratorAssistantConnections } from "@deskohub/workspace-backend/features/administrators/backend/administrator-assistant-connections.service";
import { FioAccountPollRepository } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-account-poll.repository";
import { PostHogEmailDeliveryRepository } from "@deskohub/workspace-backend/shared/backend/email/posthog-email-deliveries.repository";
import { consumeRecoveryWake } from "@deskohub/workspace-backend/workers/recovery-wake";
import { NodeCrypto } from "@effect/platform-node";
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
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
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
    type PublisherBehavior = "accept" | "reject" | "stall" | "stallAfterFirst";
    const run = async (
      testBody: (
        client: Awaited<ReturnType<typeof openClient>>
      ) => Promise<void>,
      behavior: PublisherBehavior = "accept"
    ) => {
      const client = await openClient(behavior);
      try {
        await testBody(client);
      } finally {
        await client.close();
      }
    };
    const openClient = async (behavior: PublisherBehavior) => {
      const attempts: QueuePublication[] = [];
      const atAcceptance: number[] = [];
      const afterCommit = Promise.withResolvers<void>();
      let now = Date.now();
      const writeWake = makeWriteWake(
        {
          publish: (task) =>
            Effect.gen(function* () {
              attempts.push(task);
              atAcceptance.push((yield* Effect.promise(visible)) ?? -1);
              if (atAcceptance.at(-1) === 1) afterCommit.resolve();
              if (
                behavior === "stall" ||
                (behavior === "stallAfterFirst" && attempts.length > 1)
              )
                return yield* Effect.never;
              if (behavior === "reject")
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
        retried: afterCommit.promise,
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
      await run(async ({ insert, atAcceptance, retried }) => {
        await Effect.runPromise(insert);
        await retried;
        expect(atAcceptance).toEqual([0, 1]);
        expect(await visible()).toBe(1);
      }, "reject");
    });
    test.each(["ordinary", "long"])(
      "a stalled publisher gets only one foreground budget for a %s transaction",
      async (duration) => {
        const long = duration === "long";
        await run(
          async ({
            service,
            insert,
            advance,
            atAcceptance,
            retried,
            unsafe,
          }) => {
            // Exclude the initial PostgreSQL connection from the latency check.
            await Effect.runPromise(unsafe("select 1"));
            const started = performance.now();
            await Effect.runPromise(
              long
                ? service.transaction(insert.pipe(Effect.andThen(advance)))
                : insert
            );
            expect(performance.now() - started).toBeLessThan(950);
            await retried;
            expect(atAcceptance).toEqual(long ? [0, 0, 1] : [0, 1]);
            expect(await visible()).toBe(1);
          },
          long ? "stallAfterFirst" : "stall"
        );
      },
      10000
    );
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
    test("assistant and CLI provenance never arm a wake for an authenticated read", async () => {
      const actor = await Effect.runPromise(
        workspaceFixtures(database.db).account("wake-usage", {
          roles: ["administrator"],
        })
      );
      const token = await Effect.runPromise(
        makeCliAuthenticationSecret().pipe(Effect.provide(NodeCrypto.layer))
      );
      const createdAt = Temporal.Now.instant().subtract({ minutes: 10 });
      await Effect.runPromise(
        database.db.insert(cliSessions).values({
          id: CliSessionId.make(crypto.randomUUID()),
          approvedByAccountId: actor.accountId,
          approvedByAccountEmail: actor.email,
          tokenHash: await Effect.runPromise(
            digestCliAuthenticationSecret(token).pipe(
              Effect.provide(NodeCrypto.layer)
            )
          ),
          clientName: "Wake test",
          cliVersion: "1.0.0",
          buildTarget: "development",
          createdAt,
          lastUsedAt: createdAt,
        })
      );
      await run(async ({ service, attempts, insert }) => {
        await Effect.runPromise(
          Effect.gen(function* () {
            const assistants = yield* AdministratorAssistantConnections;
            const cli = yield* CliAuthentication;
            for (const clientName of ["Synthetic", "Same connection"]) {
              yield* assistants.connect({
                actor,
                clientName,
                oauthClientId: "https://assistant.example.test/client.json",
              });
              yield* cli.authenticateSession(`Bearer ${token}`);
            }
          }).pipe(
            Effect.provide(
              Layer.merge(
                AdministratorAssistantConnections.Default,
                CliAuthentication.WithDependencies
              ).pipe(Layer.provide(Layer.succeed(WorkspaceDatabase, service)))
            )
          )
        );
        expect(attempts).toEqual([]);
        await Effect.runPromise(insert);
        expect(attempts).toHaveLength(1);
      });
    });
    test("Fio poll metadata and empty PostHog signals are silent without suppressing a later write in the same transaction", async () => {
      await run(async ({ service, attempts, insert }) => {
        const now = Temporal.Now.instant();
        const bookkeeping = Effect.gen(function* () {
          const polls = yield* FioAccountPollRepository;
          const deliveries = yield* PostHogEmailDeliveryRepository;
          yield* polls.initialize("synthetic");
          yield* polls.update("synthetic", { coveredThrough: "2026-01-01" });
          yield* deliveries.expireRetentionEnded(now);
          yield* deliveries.claim({ trigger: "signal", now });
        }).pipe(
          Effect.provide(
            Layer.merge(
              FioAccountPollRepository.Default,
              PostHogEmailDeliveryRepository.Default
            ).pipe(Layer.provide(Layer.succeed(WorkspaceDatabase, service)))
          )
        );
        await Effect.runPromise(service.transaction(bookkeeping));
        expect(attempts).toEqual([]);
        await Effect.runPromise(
          service.transaction(bookkeeping.pipe(Effect.andThen(insert)))
        );
        expect(attempts).toHaveLength(1);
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
