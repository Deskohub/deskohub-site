import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import { budgetKeyDigest } from "@deskohub/workspace-backend/shared/backend/request-budget/request-budget-key";
import { sql } from "drizzle-orm";
import { Cause, Duration, Effect, Exit } from "effect";
import { Statement } from "effect/sql";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { orderIdSchema } from "@/features/order";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { openDatabasePool } from "@/shared/testing/workspace-database-pool.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  WorkspaceDatabase,
  type WorkspaceTransaction,
} from "./database.service";
import { makeDatabaseClient } from "./database-client";
import { WorkspaceDatabaseAdvisoryLock } from "./postgres-advisory-lock";
import { isLockWaitTimeout } from "./sql-constraint";
import { WorkspaceLockSections, WorkspaceLocks } from "./workspace-locks";

const suiteDatabase =
  await createWorkspacePostgresSuiteDatabase("workspace_locks");

// Records the lock and lock_timeout statements the registry sends, as Effect
// SQL compiles them for the driver.
const recorded: Array<{
  readonly text: string;
  readonly values: ReadonlyArray<unknown>;
}> = [];
const recordLockStatements: Statement.Transformer = (statement) =>
  Effect.sync(() => {
    const [text, values] = statement.compile();
    if (/pg_advisory_xact_lock|lock_timeout/.test(text)) {
      recorded.push({ text, values });
    }
    return statement;
  });
/** The connection string of a test pool, which always has one. */
const connectionStringOf = ({
  options,
}: {
  readonly options: { readonly connectionString?: string | undefined };
}) => {
  assert(options.connectionString, "the test pool has a connection string");
  return options.connectionString;
};

const recordingPool =
  suiteDatabase &&
  (await openDatabasePool({
    connectionString: connectionStringOf(suiteDatabase.pool),
    maxConnections: 6,
  }));
const db =
  recordingPool && (await Effect.runPromise(makeDatabaseClient(recordingPool)));
describe.skipIf(!suiteDatabase)(
  "Workspace locks on disposable Postgres",
  () => {
    if (!suiteDatabase || !recordingPool || !db) return;
    const { pool } = suiteDatabase;
    const { transaction } = WorkspaceDatabase.make(db);

    const advisoryLock = WorkspaceDatabaseAdvisoryLock.makeLayer(recordingPool);

    afterAll(async () => {
      await recordingPool.close();
      await suiteDatabase.close();
    });

    const run = <A, E>(
      effect: Effect.Effect<A, E, WorkspaceDatabaseAdvisoryLock>
    ) =>
      Effect.runPromiseExit(
        effect.pipe(
          Effect.provide(advisoryLock),
          Effect.provideService(
            Statement.CurrentTransformer,
            recordLockStatements
          )
        )
      );

    /** A defect from the guard whose message contains `fragment`. */
    const dies = (exit: Exit.Exit<unknown, unknown>, fragment: string) =>
      Exit.isFailure(exit) &&
      Cause.hasDies(exit.cause) &&
      Cause.pretty(exit.cause).includes(fragment);

    type Probe = readonly [text: string, values: ReadonlyArray<unknown>];

    /** Whether another session can take the key now; it releases it at once. */
    const freeElsewhereNow = async ([text, values]: Probe) => {
      const other = await pool.connect();
      try {
        const { rows } = await other.query<{ free: boolean }>(
          `select ${text} as free`,
          [...values]
        );
        const [result] = rows;
        assert(result, "the try-lock query returns one row");
        return result.free;
      } finally {
        other.release();
      }
    };
    const freeElsewhere = (probe: Probe) =>
      Effect.promise(() => freeElsewhereNow(probe));

    /** Today's literal SQL for a two-part key, as a try-lock. */
    const pairProbe = (namespace: string, key: string): Probe => [
      `pg_try_advisory_xact_lock(hashtext('${namespace}'), hashtext($1))`,
      [key],
    ];
    const accountProbe = (accountId: string) =>
      pairProbe("customer-account", accountId);
    const graphProbe: Probe = [
      "pg_try_advisory_xact_lock(hashtext('referral-attribution'), hashtext('graph'))",
      [],
    ];

    const accountId = () =>
      customerAccountIdSchema.make(`account-${crypto.randomUUID()}`);
    /** Two account IDs in ascending order. */
    const accountPair = () => {
      const [first, second] = [accountId(), accountId()].sort();
      assert(first && second, "both account IDs are sorted");
      return [first, second] as const;
    };

    const lockTimeout = Effect.map(
      db.execute<{ lock_timeout: string }>(
        sql`select current_setting('lock_timeout') as lock_timeout`
      ),
      ({ rows }) => {
        const [setting] = rows;
        assert(setting, "current_setting returns one row");
        return setting.lock_timeout;
      }
    );

    describe("every operation locks today's key", () => {
      const id = crypto.randomUUID();
      const checkoutKey = 8_412_345_678_901n;
      const operations: ReadonlyArray<
        readonly [
          name: string,
          take: Effect.Effect<void, unknown, WorkspaceTransaction>,
          probe: Probe,
        ]
      > = [
        ["referralGraph", WorkspaceLocks.referralGraph(), graphProbe],
        [
          "customerAccount",
          WorkspaceLocks.customerAccount(
            customerAccountIdSchema.make(`account-${id}`)
          ),
          accountProbe(`account-${id}`),
        ],
        [
          "analyticsConsentLedger",
          WorkspaceLocks.analyticsConsentLedger(
            customerAccountIdSchema.make(`account-${id}`)
          ),
          pairProbe("analytics-consent-ledger", `account-${id}`),
        ],
        [
          "referralFirstBooking",
          WorkspaceLocks.referralFirstBooking(
            dotyposCustomerIdSchema.make(`customer-${id}`)
          ),
          pairProbe("referral-first-booking", `customer-${id}`),
        ],
        [
          "agentBookingRequest",
          WorkspaceLocks.agentBookingRequest(`request-${id}`),
          pairProbe("agent-booking-request", `request-${id}`),
        ],
        [
          "checkoutSession",
          WorkspaceLocks.checkoutSession(checkoutKey),
          ["pg_try_advisory_xact_lock($1::bigint)", [checkoutKey.toString()]],
        ],
        [
          "manualInvoiceCreation",
          WorkspaceLocks.manualInvoiceCreation(`invoice-${id}`),
          pairProbe("manual-invoice-creation", `invoice-${id}`),
        ],
        [
          "customerEmail",
          WorkspaceLocks.customerEmail(
            ` ${testEmailAddress(`lock-${id}`).toUpperCase()} `
          ),
          pairProbe(
            "customer-email",
            budgetKeyDigest("customer-email", testEmailAddress(`lock-${id}`))
          ),
        ],
        [
          "manualInvoiceIssue",
          WorkspaceLocks.manualInvoiceIssue(`invoice-${id}`),
          ["pg_try_advisory_xact_lock(hashtext($1))", [`invoice-${id}`]],
        ],
        [
          "automationFireEntry",
          WorkspaceLocks.automationFireEntry(`campaign-${id}`),
          pairProbe("email-automation-fire-entry", `campaign-${id}`),
        ],
        [
          "requestBudget",
          WorkspaceLocks.requestBudget(`policy-${id}`),
          pairProbe("request-budget", `policy-${id}`),
        ],
        [
          "standaloneAccessCodeDevice",
          WorkspaceLocks.standaloneAccessCodeDevice(`device-${id}`),
          pairProbe("standalone-access-code", `device-${id}`),
        ],
        [
          "legacyAdministrator",
          WorkspaceLocks.legacyAdministrator(`admin-${id}`),
          pairProbe("legacy-administrator", `admin-${id}`),
        ],
        [
          "automationUnitSlots",
          WorkspaceLocks.automationUnitSlots(),
          [
            "pg_try_advisory_xact_lock(hashtext('email-automation-unit-slots'), hashtext('engine'))",
            [],
          ],
        ],
      ];

      for (const [name, take, probe] of operations) {
        test(name, async () => {
          const exit = await run(
            transaction(Effect.andThen(take, freeElsewhere(probe)))
          );
          expect(exit).toStrictEqual(Exit.succeed(false));
          expect(await freeElsewhereNow(probe)).toBe(true);
        });
      }

      test("signInEmail section", async () => {
        const digest = `digest-${id}`;
        const probe = pairProbe("sign-in-email", digest);
        const exit = await run(
          WorkspaceLockSections.signInEmail(digest)(freeElsewhere(probe))
        );
        expect(exit).toStrictEqual(Exit.succeed(false));
        expect(await freeElsewhereNow(probe)).toBe(true);
      });

      test("reservationOrder section", async () => {
        const orderId = workspaceReservationIdSchema.make(`order-${id}`);
        const probe = pairProbe("reservation-order", orderId);
        const exit = await run(
          WorkspaceLockSections.reservationOrder(orderId)(freeElsewhere(probe))
        );
        expect(exit).toStrictEqual(Exit.succeed(false));
        expect(await freeElsewhereNow(probe)).toBe(true);
      });

      test("capacity dates nest under an order with one permit and release on failure", async () => {
        const orderId = workspaceReservationIdSchema.make(`capacity-${id}`);
        const day = Temporal.PlainDate.from("2099-03-29");
        const followingDay = day.add({ days: 1 });
        const dates = [followingDay, day, followingDay];
        const order = pairProbe("reservation-order", orderId);
        const dateProbes = dates
          .slice(0, 2)
          .map((date) => pairProbe("reservation-capacity", date.toString()));
        const smallPool = await openDatabasePool({
          connectionString: connectionStringOf(pool),
          maxConnections: 2,
        });
        try {
          const result = await WorkspaceLockSections.reservationOrder(orderId)(
            Effect.gen(function* () {
              const inner = yield* WorkspaceLockSections.reservationCapacity(
                dates
              )(
                Effect.gen(function* () {
                  const free = yield* Effect.forEach(
                    [order, ...dateProbes],
                    freeElsewhere
                  );
                  return yield* Effect.fail(free);
                })
              ).pipe(Effect.flip);
              const after = yield* Effect.forEach(
                [order, ...dateProbes],
                freeElsewhere
              );
              return { inner, after };
            })
          ).pipe(
            Effect.provide(WorkspaceDatabaseAdvisoryLock.makeLayer(smallPool)),
            Effect.timeout("5 seconds"),
            Effect.runPromise
          );
          expect(result).toEqual({
            inner: [false, false, false],
            after: [false, true, true],
          });
          expect(await freeElsewhereNow(order)).toBe(true);
        } finally {
          await smallPool.close();
        }
      });

      test("customerAccount section", async () => {
        const account = accountId();
        const probe = accountProbe(account);
        const exit = await run(
          WorkspaceLockSections.customerAccount(account)(freeElsewhere(probe))
        );
        expect(exit).toStrictEqual(Exit.succeed(false));
        expect(await freeElsewhereNow(probe)).toBe(true);
      });
    });

    test("customerAccounts takes each account once, in ascending ID order", async () => {
      const [first, second] = accountPair();
      recorded.length = 0;
      const exit = await run(
        transaction(
          WorkspaceLocks.customerAccounts([second, first, second]).pipe(
            Effect.andThen(
              Effect.all([
                freeElsewhere(accountProbe(first)),
                freeElsewhere(accountProbe(second)),
              ])
            )
          )
        )
      );
      expect(exit).toStrictEqual(Exit.succeed([false, false]));
      expect(recorded.map(({ values }) => values)).toEqual([
        ["customer-account", first],
        ["customer-account", second],
      ]);
    });

    test("a lower rank after a higher one dies", async () => {
      const exit = await run(
        transaction(
          WorkspaceLocks.customerAccount(accountId()).pipe(
            Effect.andThen(WorkspaceLocks.referralGraph())
          )
        )
      );
      expect(dies(exit, "out of rank order")).toBe(true);
      const [first, second] = accountPair();
      const descending = await run(
        transaction(
          WorkspaceLocks.customerAccount(second).pipe(
            Effect.andThen(WorkspaceLocks.customerAccount(first))
          )
        )
      );
      expect(dies(descending, "out of rank order")).toBe(true);
    });

    test("a held key is taken again without a report, and the statement runs again", async () => {
      const account = accountId();
      recorded.length = 0;
      const exit = await run(
        transaction(
          Effect.all([
            WorkspaceLocks.customerAccount(account),
            WorkspaceLocks.referralFirstBooking(
              dotyposCustomerIdSchema.make(`customer-${account}`)
            ),
            WorkspaceLocks.customerAccount(account),
          ])
        )
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(recorded).toHaveLength(3);
    });

    test("a rolled-back savepoint drops its locks from the ledger; a re-take runs and holds", async () => {
      const account = accountId();
      const exit = await run(
        transaction(
          Effect.gen(function* () {
            yield* transaction(
              WorkspaceLocks.customerAccount(account).pipe(
                Effect.andThen(Effect.fail("roll back" as const))
              )
            ).pipe(Effect.ignore);
            const releasedByPostgres = yield* freeElsewhere(
              accountProbe(account)
            );
            // In rank order only if the ledger forgot the account lock.
            yield* WorkspaceLocks.referralGraph();
            yield* WorkspaceLocks.customerAccount(account);
            return [
              releasedByPostgres,
              yield* freeElsewhere(accountProbe(account)),
            ];
          })
        )
      );
      expect(exit).toStrictEqual(Exit.succeed([true, false]));
    });

    test("a successful savepoint keeps its locks in the ledger", async () => {
      const exit = await run(
        transaction(
          transaction(WorkspaceLocks.customerAccount(accountId())).pipe(
            Effect.andThen(WorkspaceLocks.referralGraph())
          )
        )
      );
      expect(dies(exit, "out of rank order")).toBe(true);
    });

    test("the ledger ends with its root transaction", async () => {
      const exit = await run(
        transaction(WorkspaceLocks.customerAccount(accountId())).pipe(
          Effect.andThen(transaction(WorkspaceLocks.referralGraph()))
        )
      );
      expect(Exit.isSuccess(exit)).toBe(true);
    });

    test("an interrupted savepoint drops its locks from the ledger and Postgres", async () => {
      const account = accountId();
      const exit = await run(
        transaction(
          Effect.gen(function* () {
            yield* transaction(
              WorkspaceLocks.customerAccount(account).pipe(
                Effect.andThen(Effect.never)
              )
            ).pipe(Effect.timeout("100 millis"), Effect.ignore);
            const releasedByPostgres = yield* freeElsewhere(
              accountProbe(account)
            );
            // In rank order only if the ledger forgot the account lock.
            yield* WorkspaceLocks.referralGraph();
            return releasedByPostgres;
          })
        )
      );
      expect(exit).toStrictEqual(Exit.succeed(true));
    });

    test("an in-order bounded wait runs in a savepoint and restores lock_timeout", async () => {
      recorded.length = 0;
      const exit = await run(
        transaction(
          Effect.gen(function* () {
            yield* db.execute(sql`set local lock_timeout = '7s'`);
            yield* WorkspaceLocks.referralGraph({
              boundedWait: Duration.seconds(5),
            });
            return [yield* lockTimeout, yield* freeElsewhere(graphProbe)];
          })
        )
      );
      expect(exit).toStrictEqual(Exit.succeed(["7s", false]));
      expect(recorded.flatMap(({ values }) => values)).toContain("5000ms");
    });

    test("an in-order bounded wait under contention fails with a lock timeout and restores lock_timeout", async () => {
      const holder = await pool.connect();
      try {
        await holder.query("begin");
        await holder.query(
          "select pg_advisory_xact_lock(hashtext('referral-attribution'), hashtext('graph'))"
        );
        recorded.length = 0;
        const exit = await run(
          transaction(
            Effect.gen(function* () {
              yield* db.execute(sql`set local lock_timeout = '7s'`);
              const error = yield* Effect.flip(
                WorkspaceLocks.referralGraph({
                  boundedWait: Duration.millis(200),
                })
              );
              return [isLockWaitTimeout(error), yield* lockTimeout];
            })
          ).pipe(Effect.timeout("20 seconds"))
        );
        expect(exit).toStrictEqual(Exit.succeed([true, "7s"]));
        expect(recorded.flatMap(({ values }) => values)).toContain("200ms");
      } finally {
        await holder.query("rollback");
        holder.release();
      }
    });

    test("an out-of-order bounded wait under a section-held higher rank runs in a savepoint and restores lock_timeout", async () => {
      recorded.length = 0;
      const exit = await run(
        WorkspaceLockSections.customerAccount(accountId())(
          transaction(
            Effect.gen(function* () {
              yield* db.execute(sql`set local lock_timeout = '7s'`);
              yield* WorkspaceLocks.referralGraph({
                boundedWait: Duration.seconds(5),
              });
              return [yield* lockTimeout, yield* freeElsewhere(graphProbe)];
            })
          )
        )
      );
      expect(exit).toStrictEqual(Exit.succeed(["7s", false]));
      expect(recorded.flatMap(({ values }) => values)).toContain("5000ms");
    });

    test("the reservationOrder section admits a payment settlement's referral locks without a bounded wait", async () => {
      const orderId = workspaceReservationIdSchema.make(
        `order-${crypto.randomUUID()}`
      );
      const customer = dotyposCustomerIdSchema.make(
        `customer-${crypto.randomUUID()}`
      );
      const exit = await run(
        WorkspaceLockSections.reservationOrder(orderId)(
          transaction(
            Effect.gen(function* () {
              yield* WorkspaceLocks.referralGraph();
              yield* WorkspaceLocks.referralFirstBooking(customer);
              return yield* freeElsewhere(graphProbe);
            })
          )
        )
      );
      expect(exit).toStrictEqual(Exit.succeed(false));
    });

    test("an out-of-order bounded wait under a transaction-held higher rank dies", async () => {
      const exit = await run(
        transaction(
          WorkspaceLocks.customerAccount(accountId()).pipe(
            Effect.andThen(
              WorkspaceLocks.referralGraph({ boundedWait: Duration.seconds(5) })
            )
          )
        )
      );
      expect(dies(exit, "out of rank order")).toBe(true);
    });

    test("a bounded wait that expires fails with a lock timeout, and the transaction continues", async () => {
      const holder = await pool.connect();
      try {
        await holder.query("begin");
        await holder.query(
          "select pg_advisory_xact_lock(hashtext('referral-attribution'), hashtext('graph'))"
        );
        recorded.length = 0;
        const exit = await run(
          WorkspaceLockSections.customerAccount(accountId())(
            transaction(
              Effect.gen(function* () {
                const error = yield* Effect.flip(
                  WorkspaceLocks.referralGraph({ boundedWait: 0.4 })
                );
                return [isLockWaitTimeout(error), yield* lockTimeout];
              })
            )
          ).pipe(Effect.timeout("20 seconds"))
        );
        expect(exit).toStrictEqual(Exit.succeed([true, "0"]));
        // 0.4 ms rounds up to whole milliseconds; 0 would disable the timeout.
        expect(recorded.flatMap(({ values }) => values)).toContain("1ms");
      } finally {
        await holder.query("rollback");
        holder.release();
      }
    });

    for (const boundedWait of [0, -5, Number.POSITIVE_INFINITY] as const) {
      test(`a bounded wait of ${boundedWait} ms dies`, async () => {
        const exit = await run(
          transaction(WorkspaceLocks.referralGraph({ boundedWait }))
        );
        expect(dies(exit, "positive, finite")).toBe(true);
      });
    }

    test("a key an enclosing section holds dies at once instead of waiting on the section", async () => {
      const account = accountId();
      const exit = await run(
        WorkspaceLockSections.customerAccount(account)(
          transaction(WorkspaceLocks.customerAccount(account))
        ).pipe(Effect.timeout("20 seconds"))
      );
      expect(dies(exit, "enclosing lock section")).toBe(true);
    });

    /** Runs with `NODE_ENV` set, so a check cannot depend on the environment. */
    const runWithNodeEnv = async <A, E>(
      nodeEnv: string,
      effect: Effect.Effect<A, E, WorkspaceDatabaseAdvisoryLock>
    ) => {
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = nodeEnv;
      try {
        return await run(effect);
      } finally {
        process.env.NODE_ENV = previous;
      }
    };

    for (const nodeEnv of ["test", "production"] as const) {
      test(`an out-of-order lock dies before it is taken, naming locks and not keys (NODE_ENV=${nodeEnv})`, async () => {
        const account = accountId();
        const exit = await runWithNodeEnv(
          nodeEnv,
          transaction(
            Effect.gen(function* () {
              yield* WorkspaceLocks.customerAccount(account);
              const taken = yield* Effect.exit(WorkspaceLocks.referralGraph());
              return { taken, graphFree: yield* freeElsewhere(graphProbe) };
            })
          )
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        if (!Exit.isSuccess(exit)) return;
        const { taken, graphFree } = exit.value;
        expect(dies(taken, "out of rank order")).toBe(true);
        for (const name of ["referralGraph", "customerAccount"]) {
          expect(dies(taken, name)).toBe(true);
        }
        expect(
          Exit.isFailure(taken) && Cause.pretty(taken.cause)
        ).not.toContain(account);
        expect(graphFree).toBe(true);
      });

      test(`a section entered inside a transaction dies before it is held, naming locks and not keys (NODE_ENV=${nodeEnv})`, async () => {
        const account = accountId();
        const exit = await runWithNodeEnv(
          nodeEnv,
          transaction(
            Effect.gen(function* () {
              yield* WorkspaceLocks.referralGraph();
              const entered = yield* Effect.exit(
                WorkspaceLockSections.customerAccount(account)(
                  Effect.succeed("ran")
                )
              );
              return {
                entered,
                accountFree: yield* freeElsewhere(accountProbe(account)),
              };
            })
          )
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        if (!Exit.isSuccess(exit)) return;
        const { entered, accountFree } = exit.value;
        expect(dies(entered, "inside a Workspace transaction")).toBe(true);
        for (const name of ["customerAccount", "referralGraph"]) {
          expect(dies(entered, name)).toBe(true);
        }
        expect(
          Exit.isFailure(entered) && Cause.pretty(entered.cause)
        ).not.toContain(account);
        expect(accountFree).toBe(true);
      });
    }

    describe("sections nest in declaration order", () => {
      type SectionName = keyof typeof WorkspaceLockSections;
      type Section = <A, E>(
        effect: Effect.Effect<A, E, WorkspaceDatabaseAdvisoryLock>
      ) => Effect.Effect<A, unknown, WorkspaceDatabaseAdvisoryLock>;
      const syntheticKey = (name: SectionName) =>
        `${name}-${crypto.randomUUID()}`;
      /** Each section on a fresh synthetic key. */
      const sectionOnFreshKey = {
        signInEmail: () =>
          WorkspaceLockSections.signInEmail(syntheticKey("signInEmail")),
        reservationOrder: () =>
          WorkspaceLockSections.reservationOrder(
            workspaceReservationIdSchema.make(syntheticKey("reservationOrder"))
          ),
        unlimitedPassRecovery: () =>
          WorkspaceLockSections.unlimitedPassRecovery(
            orderIdSchema.make(crypto.randomUUID())
          ),
        customerAccount: () =>
          WorkspaceLockSections.customerAccount(
            customerAccountIdSchema.make(syntheticKey("customerAccount"))
          ),
        reservationCapacity: () =>
          WorkspaceLockSections.reservationCapacity([
            Temporal.PlainDate.from("2099-01-01"),
          ]),
        passPurchaseFulfillment: () =>
          WorkspaceLockSections.passPurchaseFulfillment(
            orderIdSchema.make(crypto.randomUUID())
          ),
        customerEmail: () =>
          WorkspaceLockSections.customerEmail(syntheticKey("customerEmail")),
        reservationInviteeNotices: () =>
          WorkspaceLockSections.reservationInviteeNotices(
            workspaceReservationIdSchema.make(
              syntheticKey("reservationInviteeNotices")
            )
          ),
      } satisfies Record<SectionName, () => Section>;
      /** Enters the named section on a fresh synthetic key. */
      const enter = (name: SectionName): Section => sectionOnFreshKey[name]();
      const isSectionName = (key: string): key is SectionName =>
        Object.hasOwn(WorkspaceLockSections, key);
      // Declaration order, which is the nesting order under test.
      const declared = Object.keys(WorkspaceLockSections).filter(isSectionName);

      for (const [index, outer] of declared.entries()) {
        for (const inner of declared.slice(index + 1)) {
          test(`${inner} inside ${outer} is held; ${outer} inside ${inner} dies`, async () => {
            expect(
              await run(enter(outer)(enter(inner)(Effect.succeed("nested"))))
            ).toStrictEqual(Exit.succeed("nested"));
            const reversed = await run(
              enter(inner)(enter(outer)(Effect.succeed("nested")))
            );
            expect(dies(reversed, "out of section order")).toBe(true);
            for (const name of [outer, inner]) {
              expect(dies(reversed, name)).toBe(true);
            }
          });
        }
      }

      test("customerAccount nests inside signInEmail, holding both; the reverse dies before signInEmail is held", async () => {
        const digest = `digest-${crypto.randomUUID()}`;
        const account = accountId();
        const digestProbe = pairProbe("sign-in-email", digest);
        const nested = await run(
          WorkspaceLockSections.signInEmail(digest)(
            WorkspaceLockSections.customerAccount(account)(
              Effect.all([
                freeElsewhere(digestProbe),
                freeElsewhere(accountProbe(account)),
              ])
            )
          )
        );
        expect(nested).toStrictEqual(Exit.succeed([false, false]));

        const reversed = await run(
          WorkspaceLockSections.customerAccount(account)(
            Effect.gen(function* () {
              const entered = yield* Effect.exit(
                WorkspaceLockSections.signInEmail(digest)(Effect.void)
              );
              return {
                entered,
                digestFree: yield* freeElsewhere(digestProbe),
              };
            })
          )
        );
        expect(Exit.isSuccess(reversed)).toBe(true);
        if (!Exit.isSuccess(reversed)) return;
        const { entered, digestFree } = reversed.value;
        expect(dies(entered, "out of section order")).toBe(true);
        for (const name of ["signInEmail", "customerAccount"]) {
          expect(dies(entered, name)).toBe(true);
        }
        expect(
          Exit.isFailure(entered) && Cause.pretty(entered.cause)
        ).not.toContain(digest);
        expect(digestFree).toBe(true);
      });

      test("one section nests on ascending keys; a descending key dies", async () => {
        const [first, second] = accountPair();
        const section = WorkspaceLockSections.customerAccount;
        expect(
          await run(section(first)(section(second)(Effect.succeed("nested"))))
        ).toStrictEqual(Exit.succeed("nested"));
        const descending = await run(
          section(second)(section(first)(Effect.void))
        );
        expect(dies(descending, "out of section order")).toBe(true);
      });

      test("the same key inside its own section still dies as reentry", async () => {
        const account = accountId();
        const section = WorkspaceLockSections.customerAccount;
        const exit = await run(section(account)(section(account)(Effect.void)));
        expect(dies(exit, "not reentrant")).toBe(true);
      });
    });
  }
);
