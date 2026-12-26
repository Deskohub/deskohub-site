import "@/shared/testing/workspace-test-env";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DotyposTableIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { AuthCleanupService } from "@deskohub/workspace-backend/features/account/backend/auth/auth-cleanup.service";
import {
  accountRecordColumns,
  unusedGiftLoginBatchSize,
} from "@deskohub/workspace-backend/features/account/backend/auth/unused-gift-logins";
import {
  ensurePassHolderAccount,
  holdPassHolderAccount,
} from "@deskohub/workspace-backend/features/account/backend/customer-account-by-email";
import { settlePassPurchase } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-settlement";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { eq, getColumnTable, getTableName } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { WorkspaceDatabase, WorkspaceTransaction } from "@/db/database.service";
import {
  orders,
  passAdministrationChanges,
  passPurchases,
  paymentAttempts,
} from "@/db/schema";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@/features/account/customer-account";
import { type OrderId, orderIdSchema } from "@/features/order";
import {
  syntheticDotyposCustomerId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  holdPostgresTransaction,
  waitForPostgresLockWaiter,
} from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

/** The daily run every test sweeps at. */
const now = Temporal.Instant.from("2026-12-01T03:00:00Z");
const longAgo = Temporal.Instant.from("2026-06-01T10:00:00Z");

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "unused gift login cleanup",
  () => {
    let suite: WorkspacePostgresSuiteDatabase | null;
    let buyer: CustomerAccountId;
    const database = () => requireTestDatabase(suite);
    const query = (sql: string, values: readonly unknown[] = []) =>
      database().pool.query(sql, [...values]);

    beforeAll(async () => {
      suite = await createWorkspacePostgresSuiteDatabase("unused_gift_logins");
      ({ accountId: buyer } = await Effect.runPromise(
        workspaceFixtures(database().db).account("gift-buyer")
      ));
    });
    afterAll(async () => {
      await suite?.close();
    });

    const sweep = Effect.flatMap(AuthCleanupService, (cleanup) =>
      cleanup.deleteExpiredRows({ now: new Date(now.epochMilliseconds) })
    ).pipe(
      Effect.provide(
        Layer.fresh(
          AuthCleanupService.Default.pipe(
            Layer.provide(Layer.suspend(() => database().layer))
          )
        )
      )
    );
    const runSweep = () => Effect.runPromise(sweep);

    /** An unpaid gift whose pass has ended, held by `holder`. */
    const insertGift = async (
      holder: CustomerAccountId,
      {
        product = "entry-pack",
        paymentState = "not_started",
        status = "pending_payment",
        validUntil = "2026-09-01",
      }: {
        readonly product?: "entry-pack" | "unlimited";
        readonly paymentState?: string;
        readonly status?: string;
        readonly validUntil?: string;
      } = {}
    ) => {
      const orderId = orderIdSchema.make(crypto.randomUUID());
      await query(
        `insert into orders (id, kind, dotypos_customer_id, payment_state,
           fulfillment_state, created_at, updated_at)
         values ($1, 'pass-purchase', 'gift-buyer', $2, 'not_started', $3, $3)`,
        [orderId, paymentState, longAgo.toString()]
      );
      const pack = product === "entry-pack";
      await query(
        `insert into pass_purchases (id, buyer_account_id, holder_account_id,
           product, tier, entry_count, unlimited_coffee, status, valid_from,
           valid_until, quote, locale, created_at)
         values ($1, $2, $3, $4, 'open-space', $5, $6, $7, '2026-06-01', $8,
           '{}', 'en-US', $9)`,
        [
          orderId,
          buyer,
          holder,
          product,
          pack ? 5 : null,
          pack ? null : false,
          status,
          validUntil,
          longAgo.toString(),
        ]
      );
      return orderId;
    };

    const insertAttempt = async (
      orderId: string,
      state: string,
      { active = true, at = longAgo } = {}
    ) => {
      const id = crypto.randomUUID();
      await query(
        `insert into payment_attempts (id, order_id, provider,
           provider_order_id, state, failure_code, amount_value,
           amount_exponent, currency, created_at, updated_at)
         values ($1, $2, 'nexi', $1, $3, $4, 1000, 2, 'CZK', $5, $5)`,
        [
          id,
          orderId,
          state,
          ["failed", "cancelled", "expired"].includes(state) ? "fixture" : null,
          at.toString(),
        ]
      );
      if (active) {
        await query(
          "update orders set active_payment_attempt_id = $2 where id = $1",
          [orderId, id]
        );
      }
      return id;
    };

    /** The login a gift purchase provisions for a new recipient. */
    const insertRecipient = () =>
      Effect.runPromise(
        workspaceFixtures(database().db).account("gift-recipient", {
          verified: false,
          createdAt: longAgo,
        })
      );
    const abandonedGift = async (gift?: Parameters<typeof insertGift>[1]) => {
      const recipient = await insertRecipient();
      return {
        ...recipient,
        orderId: await insertGift(recipient.accountId, gift),
      };
    };

    const standing = async (accountId: CustomerAccountId) => {
      const { rows } = await query(
        `select u.id is not null as login, a.deleted_at is not null as deleted
         from customer_accounts a left join auth."user" u on u.id = a.id
         where a.id = $1`,
        [accountId]
      );
      return rows[0];
    };
    const kept = { login: true, deleted: false };
    const removed = { login: false, deleted: true };

    test("removes the logins of gifts that ended unpaid and keeps the purchases", async () => {
      const untouched = await abandonedGift();
      const failed = await abandonedGift({
        paymentState: "failed",
        status: "void",
      });
      await insertAttempt(failed.orderId, "cancelled", { active: false });
      await insertAttempt(failed.orderId, "failed");
      const unlimited = await abandonedGift({
        product: "unlimited",
        paymentState: "expired",
        status: "void",
      });
      const twice = await abandonedGift();
      await insertGift(twice.accountId, { paymentState: "cancelled" });

      expect(await runSweep()).toMatchObject({ unusedGiftLogins: 4 });

      for (const gift of [untouched, failed, unlimited, twice]) {
        expect(await standing(gift.accountId)).toEqual(removed);
        const { rows } = await query(
          "select holder_account_id from pass_purchases where id = $1",
          [gift.orderId]
        );
        expect(rows).toEqual([{ holder_account_id: gift.accountId }]);
      }
      expect(await standing(buyer)).toEqual(kept);
      expect(await runSweep()).toMatchObject({ unusedGiftLogins: 0 });
    });

    test("a new gift to a cleaned-up address starts a new login", async () => {
      const gift = await abandonedGift();
      await runSweep();

      const next = await Effect.runPromise(
        Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
          transaction(ensurePassHolderAccount(gift.email))
        ).pipe(Effect.provide(database().layer))
      );

      expect(next).toBeDefined();
      expect(next).not.toBe(gift.accountId);
    });

    type Gift = Awaited<ReturnType<typeof abandonedGift>>;
    const insertClient = async () => {
      const id = crypto.randomUUID();
      await query(
        `insert into auth.oauth_client (id, client_id, redirect_uris)
         values ($1, $1, array['https://agent.example/callback'])`,
        [id]
      );
      return id;
    };
    const setAccount = (assignment: string) => (gift: Gift) =>
      query(`update customer_accounts set ${assignment} where id = $1`, [
        gift.accountId,
      ]);
    const setLogin = (assignment: string) => (gift: Gift) =>
      query(`update auth."user" set ${assignment} where id = $1`, [
        gift.accountId,
      ]);
    const setPurchase = (assignment: string) => (gift: Gift) =>
      query(`update pass_purchases set ${assignment} where id = $1`, [
        gift.orderId,
      ]);
    const setOrder = (assignment: string) => (gift: Gift) =>
      query(`update orders set ${assignment} where id = $1`, [gift.orderId]);

    const reasonsToKeep = {
      // The login was used, or is being used.
      "a verified login": setLogin("email_verified = true"),
      "a session": (gift) =>
        query(
          `insert into auth.session (id, expires_at, token, updated_at, user_id)
           values ($1, '2027-01-01', $1, now(), $2)`,
          [crypto.randomUUID(), gift.accountId]
        ),
      "a Google sign-in link": (gift) =>
        query(
          `insert into auth.account (id, issuer, account_id, provider_id, user_id, updated_at)
           values ($1, 'google', $1, 'google', $2, now())`,
          [crypto.randomUUID(), gift.accountId]
        ),
      "a passkey": (gift) =>
        query(
          `insert into auth.passkey (id, public_key, user_id, credential_id, counter, device_type, backed_up)
           values ($1, 'key', $2, $1, 0, 'singleDevice', false)`,
          [crypto.randomUUID(), gift.accountId]
        ),
      "a pending account deletion": setLogin("deletion_requested_at = now()"),
      "a linked Dotypos customer": (gift) =>
        query(
          "update customer_accounts set dotypos_customer_id = $2 where id = $1",
          [gift.accountId, syntheticDotyposCustomerId()]
        ),
      "a Dotypos customer being created": setAccount(
        "provisioning_id = gen_random_uuid()"
      ),
      "an existing customer's silent login": setAccount("legacy = true"),
      "a review account": setAccount("review = true"),
      // Records of its own.
      "an administrator role": (gift) =>
        Effect.runPromise(
          workspaceFixtures(database().db).grantRole(
            gift.accountId,
            "administrator"
          )
        ),
      "an agent grant": async (gift) =>
        query(
          `insert into auth.oauth_consent (id, client_id, user_id, scopes)
           values ($1, $2, $3, array['reservations:read'])`,
          [crypto.randomUUID(), await insertClient(), gift.accountId]
        ),
      "an agent token": async (gift) =>
        query(
          `insert into auth.oauth_refresh_token (id, token, client_id, user_id, scopes, expires_at)
           values ($1, $1, $2, $3, array['reservations:read'], '2027-01-01')`,
          [crypto.randomUUID(), await insertClient(), gift.accountId]
        ),
      "an analytics consent decision": (gift) =>
        query(
          `insert into account_analytics_consent_decisions
             (account_id, decision, document_hash, locale, decided_at, source)
           values ($1, 'grant', repeat('a', 64), 'en-US', now(), 'banner')`,
          [gift.accountId]
        ),
      "a booking": (gift) =>
        Effect.runPromise(
          workspaceFixtures(database().db).reservation({
            stage: { reservation: "confirmed" },
            author: gift.accountId,
          })
        ),
      "a pass it bought": async (gift) => {
        const other = await insertRecipient();
        const own = await insertGift(other.accountId);
        await query(
          "update pass_purchases set buyer_account_id = $2 where id = $1",
          [own, gift.accountId]
        );
      },
      "a pass it holds": async (gift) => {
        await insertGift(gift.accountId, { status: "active" });
      },
      "a pass it used up": async (gift) => {
        await insertGift(gift.accountId, { status: "depleted" });
      },
      "a cancelled pass": setPurchase("status = 'cancelled'"),
      "a gift that was issued": setPurchase("gift_issued_at = now()"),
      "a gift that was claimed": setPurchase("gift_claimed_at = now()"),
      "a gift invitation": (gift) =>
        query(
          `insert into entry_pack_gift_invitations (order_id, holder_account_id,
             locale, generation, attempts, requested_at)
           values ($1, $2, 'en-US', 0, 0, now())`,
          [gift.orderId, gift.accountId]
        ),
      "a pass change that names it": async (gift) => {
        const other = await insertRecipient();
        const pass = await insertGift(other.accountId, { status: "active" });
        await query(
          `insert into pass_administration_changes (request_id, pass_id,
             actor_account_id, actor_account_email, reason, change, requested_at)
           values (gen_random_uuid(), $1, $2, $3, 'fixture', $4, now())`,
          [
            pass,
            buyer,
            testEmailAddress("gift-administrator"),
            { _tag: "reassign", holderAccountId: gift.accountId },
          ]
        );
      },
      // The gift was paid, or could still be.
      "a paid order": setOrder("payment_state = 'paid', paid_at = now()"),
      "a complimentary order": setOrder("payment_state = 'complimentary'"),
      "a payment in progress": setOrder("payment_state = 'pending'"),
      "an order that recorded a payment time": setOrder(
        "payment_state = 'failed', paid_at = now()"
      ),
      "a payment an earlier attempt received": async (gift) => {
        await insertAttempt(gift.orderId, "paid", { active: false });
        await insertAttempt(gift.orderId, "failed");
      },
      "a refunded payment": async (gift) => {
        const attempt = await insertAttempt(gift.orderId, "paid");
        await query(
          `update payment_attempts set refund_state = 'refunded',
             refunded_amount_value = 1000, refunded_at = now() where id = $1`,
          [attempt]
        );
      },
      "a bank transfer for its order": async (gift) => {
        const attempt = await insertAttempt(gift.orderId, "expired");
        await query(
          `insert into fio_payment_settlements (order_id, payment_attempt_id,
             account_key, movement_id, variable_symbol, amount_value, currency,
             booking_date, observed_at, disposition)
           values ($1, $2, 'fixture', $2, '1', 1000, 'CZK', '2026-06-01', $3,
             'refund_required')`,
          [gift.orderId, attempt, longAgo.toString()]
        );
      },
      "an attempt nobody has settled": async (gift) => {
        await insertAttempt(gift.orderId, "pending", { active: false });
      },
      "an attempt that ended recently": async (gift) => {
        await insertAttempt(gift.orderId, "expired", {
          at: now.subtract({ hours: 24 * 29 }),
        });
      },
      "an order that changed recently": setOrder(
        "updated_at = '2026-11-20T10:00:00Z'"
      ),
      "a pass the buyer can still pay for": setPurchase(
        "valid_until = '2027-01-01'"
      ),
      "a pass that ended recently": setPurchase("valid_until = '2026-11-15'"),
      "another gift that could still be paid": async (gift) => {
        await insertGift(gift.accountId, { validUntil: "2027-01-01" });
      },
      "a pass day whose hold isn't released": async (gift) => {
        const pass = await insertGift(gift.accountId, {
          product: "unlimited",
          paymentState: "expired",
          status: "void",
        });
        await Effect.runPromise(
          workspaceFixtures(database().db).reservation({
            stage: { reservation: "held" },
            author: buyer,
            overrides: {
              passId: pass,
              serviceDate: plainDateStringSchema.make("2026-06-01"),
              passDayTableId: DotyposTableIdSchema.make("fixture-table"),
            },
          })
        );
      },
    } satisfies Record<string, (gift: Gift) => Promise<unknown>>;

    test.each(Object.entries(reasonsToKeep))(
      "keeps a login with %s",
      async (_reason, arrange) => {
        const gift = await abandonedGift();
        await arrange(gift);

        await runSweep();

        expect(await standing(gift.accountId)).toEqual(kept);
        // Leave nothing for a later test's sweep.
        await query(
          "update pass_purchases set valid_until = '2099-01-01' where holder_account_id = $1",
          [gift.accountId]
        );
      }
    );

    test("keeps an unverified login no gift provisioned", async () => {
      const account = await insertRecipient();
      await runSweep();
      expect(await standing(account.accountId)).toEqual(kept);
    });

    /** What staff asked for with a pass, and how it ended. */
    const insertChange = async (
      passId: string,
      change: {
        readonly _tag: "grant" | "reassign";
        readonly holderAccountId: CustomerAccountId;
        readonly expectedHolderAccountId?: CustomerAccountId;
      },
      {
        requestedAt = longAgo,
        failedAt = requestedAt,
        completedAt = null,
      }: {
        readonly requestedAt?: Temporal.Instant;
        readonly failedAt?: Temporal.Instant | null;
        readonly completedAt?: Temporal.Instant | null;
      } = {}
    ) => {
      await query(
        `insert into pass_administration_changes (request_id, pass_id,
           actor_account_id, actor_account_email, reason, change, requested_at,
           failed_at, completed_at)
         values (gen_random_uuid(), $1, $2, $3, 'fixture', $4, $5, $6, $7)`,
        [
          passId,
          buyer,
          testEmailAddress("gift-administrator"),
          change,
          requestedAt.toString(),
          failedAt?.toString() ?? null,
          completedAt?.toString() ?? null,
        ]
      );
    };
    type ChangeOutcome = Parameters<typeof insertChange>[2];

    /** The login of a new recipient whose Unlimited grant failed in Dotypos. */
    const failedGrant = async (outcome?: ChangeOutcome) => {
      // The pass itself would still be valid.
      const gift = await abandonedGift({
        product: "unlimited",
        paymentState: "complimentary",
        status: "void",
        validUntil: "2099-01-01",
      });
      await setOrder(
        `fulfillment_state = 'failed', fulfillment_failed_at = updated_at,
         fulfillment_failure_code = 'admin_pass_days_unavailable'`
      )(gift);
      await insertChange(
        gift.orderId,
        { _tag: "grant", holderAccountId: gift.accountId },
        outcome
      );
      return gift;
    };

    /** The login of a new recipient whom a pass was not reassigned to. */
    const failedReassignment = async (outcome?: ChangeOutcome) => {
      const recipient = await insertRecipient();
      // The buyer keeps the pass.
      const orderId = await insertGift(buyer, {
        product: "unlimited",
        status: "active",
      });
      await insertChange(
        orderId,
        {
          _tag: "reassign",
          expectedHolderAccountId: buyer,
          holderAccountId: recipient.accountId,
        },
        outcome
      );
      return { ...recipient, orderId };
    };

    const failedChanges = {
      grant: failedGrant,
      reassignment: failedReassignment,
    };

    describe.each(Object.entries(failedChanges))(
      "the login a failed %s created",
      (_change, arrange) => {
        test("is removed, and the record of the change stays", async () => {
          const recipient = await arrange();

          expect(await runSweep()).toMatchObject({ unusedGiftLogins: 1 });

          expect(await standing(recipient.accountId)).toEqual(removed);
          expect(await standing(buyer)).toEqual(kept);
          const { rows } = await query(
            "select change->>'holderAccountId' as id from pass_administration_changes where pass_id = $1",
            [recipient.orderId]
          );
          expect(rows).toEqual([{ id: recipient.accountId }]);
        });

        test("is removed once the change failed 30 days ago", async () => {
          const due = await arrange({
            failedAt: now.subtract({ hours: 24 * 30 }),
          });
          const early = await arrange({
            failedAt: now.subtract({ hours: 24 * 30 - 1 }),
          });

          await runSweep();

          expect(await standing(due.accountId)).toEqual(removed);
          expect(await standing(early.accountId)).toEqual(kept);
        });

        test.each(
          Object.entries({
            "while the change can still be retried": () =>
              arrange({ failedAt: null }),
            "when it was there before the change": () =>
              arrange({ requestedAt: longAgo.add({ hours: 1 }) }),
            "once it was verified": async () => {
              const recipient = await arrange();
              await setLogin("email_verified = true")(recipient);
              return recipient;
            },
            "once it has a session": async () => {
              const recipient = await arrange();
              await reasonsToKeep["a session"](recipient);
              return recipient;
            },
            "once it has a booking": async () => {
              const recipient = await arrange();
              await reasonsToKeep["a booking"](recipient);
              return recipient;
            },
            "when it holds another pass": async () => {
              const recipient = await arrange();
              await insertGift(recipient.accountId, { status: "active" });
              return recipient;
            },
            "when an unpaid gift to it can still be paid": async () => {
              const recipient = await arrange();
              await insertGift(recipient.accountId, {
                validUntil: "2099-01-01",
              });
              return recipient;
            },
            "when another change to it can still be retried": async () => {
              const recipient = await arrange();
              const pass = await insertGift(buyer, { status: "active" });
              await insertChange(
                pass,
                { _tag: "reassign", holderAccountId: recipient.accountId },
                { failedAt: null }
              );
              return recipient;
            },
            "when another change to it failed recently": async () => {
              const recipient = await arrange();
              const pass = await insertGift(buyer, { status: "active" });
              await insertChange(
                pass,
                { _tag: "reassign", holderAccountId: recipient.accountId },
                { failedAt: now.subtract({ hours: 24 }) }
              );
              return recipient;
            },
            "when it held a pass before": async () => {
              const recipient = await arrange();
              const pass = await insertGift(buyer, { status: "active" });
              await insertChange(
                pass,
                {
                  _tag: "reassign",
                  expectedHolderAccountId: recipient.accountId,
                  holderAccountId: buyer,
                },
                { failedAt: null, completedAt: longAgo }
              );
              return recipient;
            },
          })
        )("stays %s", async (_reason, arrangeKept) => {
          const recipient = await arrangeKept();
          expect(await runSweep()).toMatchObject({ unusedGiftLogins: 0 });
          expect(await standing(recipient.accountId)).toEqual(kept);
        });

        test("stays when its owner first signs in during a run", async () => {
          const recipient = await arrange();
          const signIn = await holdPostgresTransaction(
            database().pool,
            `update auth."user" set email_verified = true where id = $1`,
            [recipient.accountId]
          );
          const run = runSweep();
          try {
            await waitForWaiters(1);
          } finally {
            await signIn.commit();
          }

          expect(await run).toMatchObject({ unusedGiftLogins: 0 });
          expect(await standing(recipient.accountId)).toEqual(kept);
        });

        test.each(
          Object.entries({
            "a new pass": (
              passId: OrderId,
              holderAccountId: CustomerAccountId
            ) =>
              Effect.flatMap(WorkspaceTransaction, ({ db }) =>
                db
                  .update(passPurchases)
                  .set({ holderAccountId })
                  .where(eq(passPurchases.id, passId))
              ),
            "a new staff change": (
              passId: OrderId,
              holderAccountId: CustomerAccountId
            ) =>
              Effect.flatMap(WorkspaceTransaction, ({ db }) =>
                db.insert(passAdministrationChanges).values({
                  requestId: crypto.randomUUID(),
                  passId,
                  actorAccountId: buyer,
                  actorAccountEmail: testEmailAddress("gift-administrator"),
                  reason: "fixture",
                  requestedAt: now,
                  change: {
                    _tag: "reassign",
                    expectedHolderAccountId: buyer,
                    expectedHolderVersion: 0,
                    holderAccountId,
                  },
                })
              ),
          })
        )("stays when %s names it during a run", async (_name, nameHolder) => {
          const recipient = await arrange();
          const nextPass = await insertGift(buyer, { status: "active" });
          await Effect.runPromise(
            Effect.gen(function* () {
              const { transaction } = yield* WorkspaceDatabase;
              const held = yield* Deferred.make<void>();
              const commit = yield* Deferred.make<void>();
              const next = yield* transaction(
                Effect.gen(function* () {
                  expect(
                    yield* holdPassHolderAccount(recipient.accountId)
                  ).toBe(true);
                  yield* nameHolder(nextPass, recipient.accountId);
                  yield* Deferred.succeed(held, undefined);
                  yield* Deferred.await(commit);
                })
              ).pipe(Effect.forkChild({ startImmediately: true }));
              yield* Deferred.await(held);
              const run = yield* sweep.pipe(
                Effect.forkChild({ startImmediately: true })
              );
              yield* Effect.promise(() => waitForWaiters(1));
              yield* Deferred.succeed(commit, undefined);
              yield* Fiber.join(next);
              expect(yield* Fiber.join(run)).toMatchObject({
                unusedGiftLogins: 0,
              });
            }).pipe(Effect.scoped, Effect.provide(database().layer))
          );
          expect(await standing(recipient.accountId)).toEqual(kept);
        });
      }
    );

    test("keeps the login of a failed grant whose bookings aren't released", async () => {
      const recipient = await failedGrant();
      await Effect.runPromise(
        workspaceFixtures(database().db).reservation({
          stage: { reservation: "held" },
          author: buyer,
          overrides: {
            passId: recipient.orderId,
            serviceDate: plainDateStringSchema.make("2026-06-01"),
            passDayTableId: DotyposTableIdSchema.make("fixture-table"),
          },
        })
      );
      await runSweep();
      expect(await standing(recipient.accountId)).toEqual(kept);
    });

    test("waits until the pass ended 30 workspace days ago", async () => {
      const due = await abandonedGift({ validUntil: "2026-11-01" });
      const early = await abandonedGift({ validUntil: "2026-11-02" });

      await runSweep();

      expect(await standing(due.accountId)).toEqual(removed);
      expect(await standing(early.accountId)).toEqual(kept);
    });

    test("checks every column that references a login or customer account", async () => {
      const { rows } = await query(
        `select n.nspname || '.' || c.relname || '.' || a.attname as column
         from pg_constraint f
         join pg_class c on c.oid = f.conrelid
         join pg_namespace n on n.oid = c.relnamespace
         join pg_attribute a on a.attrelid = c.oid and a.attnum = f.conkey[1]
         where f.contype = 'f'
           and f.confrelid in ('auth."user"'::regclass, 'customer_accounts'::regclass)`
      );
      const covered = accountRecordColumns.map(
        (column) =>
          `${getTableConfig(getColumnTable(column)).schema ?? "public"}.${getTableName(getColumnTable(column))}.${column.name}`
      );
      expect(new Set(covered)).toEqual(
        new Set(
          rows
            .map(({ column }) => column)
            .filter(
              (column) =>
                // The login itself, and the purchases judged one by one.
                column !== "auth.user.id" &&
                column !== "public.pass_purchases.holder_account_id"
            )
        )
      );
    });

    test("removes a bounded batch per run, oldest first", async () => {
      const gifts = [];
      for (let index = 0; index <= unusedGiftLoginBatchSize; index += 1) {
        gifts.push(await abandonedGift());
      }
      const newest = gifts[3];
      await query(
        "update customer_accounts set created_at = created_at + interval '1 day' where id = $1",
        [newest?.accountId]
      );

      expect(await runSweep()).toMatchObject({
        unusedGiftLogins: unusedGiftLoginBatchSize,
      });
      expect(newest && (await standing(newest.accountId))).toEqual(kept);
      expect(await runSweep()).toMatchObject({ unusedGiftLogins: 1 });
      expect(newest && (await standing(newest.accountId))).toEqual(removed);
    });

    /** Resolves once `count` sessions of this suite's database wait on a lock. */
    const waitForWaiters = (count: number) =>
      waitForPostgresLockWaiter(database().pool, {
        condition: `(select count(*) from pg_stat_activity
          where datname = current_database()
            and cardinality(pg_blocking_pids(pid)) > 0) >= $1::int`,
        values: [count],
        description: `${count} waiting sessions`,
      });

    test("two runs at once remove a login once", async () => {
      const gift = await abandonedGift();
      const holder = await holdPostgresTransaction(
        database().pool,
        "select 1 from orders where id = $1 for update",
        [gift.orderId]
      );
      const runs = Promise.all([runSweep(), runSweep()]);
      try {
        await waitForWaiters(2);
      } finally {
        await holder.commit();
      }

      const counts = (await runs).map((run) => run.unusedGiftLogins);
      expect(counts.toSorted()).toEqual([0, 1]);
      expect(await standing(gift.accountId)).toEqual(removed);
    });

    /** The late payment's own transaction, open until `commit`. */
    const settleLatePayment = (gift: Gift, commit: Deferred.Deferred<void>) =>
      Effect.gen(function* () {
        const { transaction } = yield* WorkspaceDatabase;
        const settled = yield* Deferred.make<void>();
        const fiber = yield* transaction(
          Effect.gen(function* () {
            const { db } = yield* WorkspaceTransaction;
            yield* db
              .select({ id: orders.id })
              .from(orders)
              .where(eq(orders.id, gift.orderId))
              .for("no key update");
            yield* db
              .update(paymentAttempts)
              .set({ state: "paid", failureCode: null })
              .where(eq(paymentAttempts.orderId, gift.orderId));
            yield* db
              .update(orders)
              .set({ paymentState: "paid", paidAt: now })
              .where(eq(orders.id, gift.orderId));
            yield* settlePassPurchase(gift.orderId);
            yield* Deferred.succeed(settled, undefined);
            yield* Deferred.await(commit);
          })
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(settled);
        return fiber;
      });

    test("a payment that arrives during a run keeps the login", async () => {
      const gift = await abandonedGift({
        paymentState: "expired",
        status: "void",
      });
      await insertAttempt(gift.orderId, "expired");

      await Effect.runPromise(
        Effect.gen(function* () {
          const commit = yield* Deferred.make<void>();
          const payment = yield* settleLatePayment(gift, commit);
          const run = yield* sweep.pipe(
            Effect.forkChild({ startImmediately: true })
          );
          yield* Effect.promise(() => waitForWaiters(1));
          yield* Deferred.succeed(commit, undefined);
          yield* Fiber.join(payment);
          expect(yield* Fiber.join(run)).toMatchObject({ unusedGiftLogins: 0 });
        }).pipe(Effect.scoped, Effect.provide(database().layer))
      );

      expect(await standing(gift.accountId)).toEqual(kept);
      const { rows } = await query(
        "select status, gift_issued_at is not null as issued from pass_purchases where id = $1",
        [gift.orderId]
      );
      expect(rows).toEqual([{ status: "active", issued: true }]);
    });

    test("a gift bought while a run removes its recipient gets a new login", async () => {
      const gift = await abandonedGift();
      // Stops the run once it has locked the account and is about to remove it.
      const login = await holdPostgresTransaction(
        database().pool,
        `select 1 from auth."user" where id = $1 for key share`,
        [gift.accountId]
      );
      const run = runSweep();
      await waitForWaiters(1);
      const hold = Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
        transaction(holdPassHolderAccount(gift.accountId))
      );
      const purchase = Effect.flatMap(WorkspaceDatabase, ({ transaction }) =>
        transaction(ensurePassHolderAccount(gift.email))
      );
      const results = Effect.runPromise(
        Effect.all([hold, purchase], { concurrency: 2 }).pipe(
          Effect.provide(database().layer)
        )
      );
      try {
        await waitForWaiters(3);
      } finally {
        await login.commit();
      }

      expect(await run).toMatchObject({ unusedGiftLogins: 1 });
      const [held, holder] = await results;
      expect(held).toBe(false);
      expect(holder).toBeDefined();
      expect(holder).not.toBe(gift.accountId);
      expect(holder && (await standing(holder))).toEqual(kept);
    });

    test("a gift bought first keeps the login a run was about to remove", async () => {
      const gift = await abandonedGift();
      await Effect.runPromise(
        Effect.gen(function* () {
          const { transaction } = yield* WorkspaceDatabase;
          const held = yield* Deferred.make<void>();
          const commit = yield* Deferred.make<void>();
          const orderId = orderIdSchema.make(crypto.randomUUID());
          const purchase = yield* transaction(
            Effect.gen(function* () {
              const { db } = yield* WorkspaceTransaction;
              expect(yield* ensurePassHolderAccount(gift.email)).toBe(
                gift.accountId
              );
              const [previous] = yield* db
                .select()
                .from(passPurchases)
                .where(eq(passPurchases.id, gift.orderId));
              if (!previous) return yield* Effect.die("No gift");
              yield* db.insert(orders).values({
                id: orderId,
                kind: "pass-purchase",
                dotyposCustomerId: syntheticDotyposCustomerId(),
                paymentState: "not_started",
                fulfillmentState: "not_started",
              });
              yield* db.insert(passPurchases).values({
                ...previous,
                id: orderId,
                validUntil: plainDateStringSchema.make("2027-06-01"),
              });
              yield* Deferred.succeed(held, undefined);
              yield* Deferred.await(commit);
            })
          ).pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(held);
          const run = yield* sweep.pipe(
            Effect.forkChild({ startImmediately: true })
          );
          yield* Effect.promise(() => waitForWaiters(1));
          yield* Deferred.succeed(commit, undefined);
          yield* Fiber.join(purchase);
          expect(yield* Fiber.join(run)).toMatchObject({ unusedGiftLogins: 0 });
        }).pipe(Effect.scoped, Effect.provide(database().layer))
      );
      expect(await standing(gift.accountId)).toEqual(kept);
    });

    test.each([
      ["refused", false],
      ["recorded", true],
    ] as const)(
      "a second gift to a new address waits while the first is %s",
      async (_outcome, isRecorded) => {
        const email = testEmailAddress(`gift-twice-${isRecorded}`);
        const { first, second } = await Effect.runPromise(
          Effect.gen(function* () {
            const { transaction } = yield* WorkspaceDatabase;
            const created = yield* Deferred.make<
              CustomerAccountId | undefined
            >();
            const finish = yield* Deferred.make<void>();
            const firstGift = yield* transaction(
              Effect.gen(function* () {
                yield* Deferred.succeed(
                  created,
                  yield* ensurePassHolderAccount(email)
                );
                yield* Deferred.await(finish);
                if (!isRecorded) return yield* Effect.fail("refused" as const);
              })
            ).pipe(Effect.result, Effect.forkChild({ startImmediately: true }));
            const first = yield* Deferred.await(created);
            const secondGift = yield* transaction(
              ensurePassHolderAccount(email)
            ).pipe(Effect.forkChild({ startImmediately: true }));
            yield* Effect.promise(() => waitForWaiters(1));
            yield* Deferred.succeed(finish, undefined);
            yield* Fiber.join(firstGift);
            return { first, second: yield* Fiber.join(secondGift) };
          }).pipe(Effect.scoped, Effect.provide(database().layer))
        );

        const { rows } = await query(
          `select id from auth."user" where email = $1`,
          [email]
        );
        expect(rows).toEqual([{ id: second }]);
        expect(second === first).toBe(isRecorded);
        const { rows: accounts } = await query(
          "select id from customer_accounts where id = $1",
          [first]
        );
        expect(accounts).toHaveLength(isRecorded ? 1 : 0);
      }
    );

    test("a first sign-in during a run keeps the login", async () => {
      const gift = await abandonedGift();
      const signIn = await holdPostgresTransaction(
        database().pool,
        `update auth."user" set email_verified = true where id = $1`,
        [customerAccountIdSchema.make(gift.accountId)]
      );
      const run = runSweep();
      try {
        await waitForWaiters(1);
      } finally {
        await signIn.commit();
      }
      expect(await run).toMatchObject({ unusedGiftLogins: 0 });
      expect(await standing(gift.accountId)).toEqual(kept);
    });
  }
);
