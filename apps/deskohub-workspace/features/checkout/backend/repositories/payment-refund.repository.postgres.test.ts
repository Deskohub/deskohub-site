import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { orders, paymentAttempts } from "@/db/schema";
import {
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import {
  makeDatabaseClient,
  openDatabasePool,
} from "@/shared/testing/workspace-database-pool.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { PaymentRefundRepository } from "./payment-refund.repository";

// Refund claims scan the whole table, so other suites' payments change the batch.
const testDatabase =
  await createWorkspacePostgresSuiteDatabase("payment_refunds");
afterAll(() => testDatabase?.close());

describe.skipIf(!testDatabase)(
  "PaymentRefundRepository on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const run = <A, E>(
      operation: (
        repository: typeof PaymentRefundRepository.Service
      ) => Effect.Effect<A, E>
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* operation(yield* PaymentRefundRepository);
        }).pipe(
          Effect.provide(PaymentRefundRepository.Default),
          Effect.provide(testDatabase.layer)
        )
      );

    /** Inserts a synthetic cancelled checkout with one Nexi attempt. */
    const insertCheckout = async (input: {
      readonly attemptState: "paid" | "expired";
      readonly refundState: "not_required" | "required";
      readonly refundTargetValue?: number;
      readonly createdAt?: Temporal.Instant;
    }) => {
      const id = crypto.randomUUID();
      const paymentAttemptId = paymentAttemptIdSchema.make(
        `refund-attempt-${id}`
      );
      const { id: reservationId } = await Effect.runPromise(
        workspaceFixtures(testDatabase.db).reservation({
          stage: { reservation: "cancelled", payment: input.attemptState },
        })
      );
      await Effect.runPromise(
        testDatabase.db.insert(paymentAttempts).values({
          id: paymentAttemptId,
          orderId: standaloneReservationOrderId(reservationId),
          workspaceReservationId: reservationId,
          provider: "nexi",
          providerOrderId: NexiOrderIdSchema.make(`order-${id}`),
          state: input.attemptState,
          ...(input.attemptState === "expired" && {
            ...unpaidOutcomeColumns("abandoned"),
          }),
          refundState: input.refundState,
          ...(input.refundTargetValue !== undefined && {
            refundTargetValue: input.refundTargetValue,
          }),
          ...(input.createdAt && { createdAt: input.createdAt }),
          amountValue: 29_000,
          amountExponent: 2,
          currency: "CZK",
        })
      );
      return paymentAttemptId;
    };

    const readAttempt = async (paymentAttemptId: PaymentAttemptId) => {
      const [attempt] = await Effect.runPromise(
        testDatabase.db
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, paymentAttemptId))
      );
      return attempt;
    };

    const record = (
      paymentAttemptId: PaymentAttemptId,
      refundedAmountValue: number,
      refundedAt = Temporal.Instant.from("2026-10-05T08:30:00Z")
    ) =>
      run((repository) =>
        repository.recordRefund({
          id: paymentAttemptId,
          refundedAmountValue,
          refundedAt,
          recordedAt: Temporal.Now.instant(),
        })
      );

    const recentPaymentsSince = Temporal.Now.instant().subtract({
      hours: 30 * 24,
    });

    /** Claims a batch in which every eligible attempt is due for a check. */
    const claim = (input: {
      readonly limit: number;
      readonly checkedAt?: Temporal.Instant;
      readonly lastCheckedBefore?: Temporal.Instant;
    }) => {
      const checkedAt = input.checkedAt ?? Temporal.Now.instant();
      return run((repository) =>
        repository.claimRefundChecks({
          providers: ["nexi"],
          limit: input.limit,
          checkedAt,
          lastCheckedBefore: input.lastCheckedBefore ?? checkedAt,
          recentPaymentsSince,
        })
      );
    };

    const claimedIds = async (input: Parameters<typeof claim>[0]) =>
      (await claim(input)).map(({ attempt }) => attempt.id);

    const countPaymentAttempts = async () => {
      const { rows } = await testDatabase.pool.query<{ attempts: number }>(
        "select count(*)::int as attempts from payment_attempts"
      );
      const [row] = rows;
      assert(row, "Expected payment attempt count");
      return row.attempts;
    };

    test("checks refundable pass payments alongside reservation payments", async () => {
      const [order] = await Effect.runPromise(
        testDatabase.db
          .insert(orders)
          .values({
            kind: "pass-purchase",
            dotyposCustomerId: DotyposCustomerIdSchema.make(
              "synthetic-pass-buyer"
            ),
            paymentState: "paid",
            paidAt: Temporal.Now.instant(),
            fulfillmentState: "not_started",
          })
          .returning({ id: orders.id })
      );
      assert(order, "Expected inserted pass order");
      const [attempt] = await Effect.runPromise(
        testDatabase.db
          .insert(paymentAttempts)
          .values({
            orderId: order.id,
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(
              `order-${crypto.randomUUID()}`
            ),
            state: "paid",
            refundState: "required",
            amountValue: 29_000,
            amountExponent: 2,
            currency: "CZK",
          })
          .returning({ id: paymentAttempts.id })
      );
      assert(attempt, "Expected inserted pass payment attempt");
      const reservationAttempt = await insertCheckout({
        attemptState: "paid",
        refundState: "required",
      });

      expect(new Set(await claimedIds({ limit: 2 }))).toEqual(
        new Set([attempt.id, reservationAttempt])
      );
      expect((await readAttempt(attempt.id))?.refundCheckedAt).not.toBeNull();
    });

    test("lists paid attempts awaiting a refund and recent paid attempts without a full refund", async () => {
      const awaiting = await insertCheckout({
        attemptState: "paid",
        refundState: "required",
      });
      const recentlyPaid = await insertCheckout({
        attemptState: "paid",
        refundState: "not_required",
      });
      const paidBeforeWindow = await insertCheckout({
        attemptState: "paid",
        refundState: "not_required",
        createdAt: recentPaymentsSince.subtract({ hours: 1 }),
      });
      const neverPaid = await insertCheckout({
        attemptState: "expired",
        refundState: "not_required",
      });
      const refunded = await insertCheckout({
        attemptState: "paid",
        refundState: "required",
      });
      expect(await record(refunded, 29_000)).toBe("recorded");

      const candidates = await claim({ limit: 1_000 });
      const ids = candidates.map(({ attempt }) => attempt.id);

      expect(ids).toContain(awaiting);
      expect(ids).toContain(recentlyPaid);
      expect(ids).not.toContain(paidBeforeWindow);
      expect(ids).not.toContain(neverPaid);
      expect(ids).not.toContain(refunded);
      expect(
        candidates.find(({ attempt }) => attempt.id === awaiting)?.correlationId
      ).toBeString();
    });

    test("keeps checking a recent partially refunded payment until it is fully refunded", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "not_required",
      });

      expect(await record(paymentAttemptId, 10_000)).toBe("recorded");
      expect(await claimedIds({ limit: 1_000 })).toContain(paymentAttemptId);

      expect(await record(paymentAttemptId, 29_000)).toBe("recorded");
      expect(await claimedIds({ limit: 1_000 })).not.toContain(
        paymentAttemptId
      );
    });

    test("leaves an attempt alone until its last check is old enough", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "required",
      });
      const firstCheck = Temporal.Now.instant();
      expect(
        await claimedIds({ limit: 1_000, checkedAt: firstCheck })
      ).toContain(paymentAttemptId);

      const nextRun = firstCheck.add({ hours: 1 });
      expect(
        await claimedIds({
          limit: 1_000,
          checkedAt: nextRun,
          lastCheckedBefore: nextRun.subtract({ hours: 6 }),
        })
      ).not.toContain(paymentAttemptId);
      expect(
        await claimedIds({
          limit: 1_000,
          checkedAt: firstCheck.add({ hours: 6 }),
          lastCheckedBefore: firstCheck,
        })
      ).toContain(paymentAttemptId);
    });

    test("gives a released claim back its previous check time without undoing a later claim", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "required",
      });
      const claimOurs = async (checkedAt: Temporal.Instant) => {
        const claimed = (await claim({ limit: 1_000, checkedAt })).find(
          ({ attempt }) => attempt.id === paymentAttemptId
        );
        if (!claimed) throw new Error("Expected the attempt to be claimed");
        return claimed;
      };
      const release = (claimed: Awaited<ReturnType<typeof claimOurs>>) =>
        run((repository) =>
          repository.releaseRefundCheck({ ...claimed, id: paymentAttemptId })
        );
      const readCheckedAt = async () =>
        (await readAttempt(paymentAttemptId))?.refundCheckedAt?.toString() ??
        null;

      const firstCheck = Temporal.Instant.fromEpochMilliseconds(Date.now());
      const first = await claimOurs(firstCheck);
      expect(first.previousCheckedAt).toBeNull();
      const secondCheck = firstCheck.add({ hours: 7 });
      const second = await claimOurs(secondCheck);
      expect(second.previousCheckedAt?.equals(firstCheck)).toBe(true);

      // The first claim is stale: releasing it keeps the later stamp.
      await release(first);
      expect(await readCheckedAt()).toBe(secondCheck.toString());

      await release(second);
      expect(await readCheckedAt()).toBe(firstCheck.toString());
    });

    test("checks a recent unflagged payment while a full batch of refunds stays outstanding", async () => {
      const limit = 50;
      for (let index = 0; index < limit; index += 1) {
        await insertCheckout({ attemptState: "paid", refundState: "required" });
      }
      const unflagged = await insertCheckout({
        attemptState: "paid",
        refundState: "not_required",
      });

      // Nobody refunds the outstanding attempts between runs, so they stay
      // eligible. Fair scheduling must still reach the unflagged payment.
      const runs = Math.ceil((await countPaymentAttempts()) / limit) + 1;
      const claimed = new Set<PaymentAttemptId>();
      let checkedAt = Temporal.Now.instant();
      for (let index = 0; index < runs; index += 1) {
        checkedAt = checkedAt.add({ seconds: 1 });
        for (const id of await claimedIds({ limit, checkedAt })) {
          claimed.add(id);
        }
      }

      expect(claimed).toContain(unflagged);
    });

    test("claims every outstanding refund across runs instead of rechecking the oldest", async () => {
      const ours = new Set<PaymentAttemptId>();
      for (let index = 0; index < 30; index += 1) {
        ours.add(
          await insertCheckout({
            attemptState: "paid",
            refundState: "required",
          })
        );
      }
      const limit = 25;
      const runs = Math.ceil((await countPaymentAttempts()) / limit);

      // Nothing gets refunded between runs, like a back office that has not
      // refunded yet or a Nexi outage, so no claimed attempt leaves the queue.
      // Ordering by age alone would recheck the same oldest batch forever.
      const claimed = new Set<PaymentAttemptId>();
      let checkedAt = Temporal.Now.instant();
      for (let index = 0; index < runs; index += 1) {
        checkedAt = checkedAt.add({ seconds: 1 });
        const batch = await claimedIds({ limit, checkedAt });
        expect(batch.length).toBeLessThanOrEqual(limit);
        for (const id of batch) claimed.add(id);
      }

      expect(runs).toBeGreaterThan(1);
      for (const id of ours) {
        expect(claimed).toContain(id);
      }
    });

    test("never claims more than the limit when Postgres re-runs the claim subquery", async () => {
      // Statistics taken while payment_attempts was empty make Postgres pick a
      // nested-loop semi-join that re-runs the claim subquery for every row it
      // updates. These settings force that plan on a dedicated connection.
      const rescanningPool = await openDatabasePool({
        connectionString: testDatabase.pool.options.connectionString ?? "",
        maxConnections: 1,
        startupParameters: {
          enable_hashjoin: "off",
          enable_mergejoin: "off",
          enable_hashagg: "off",
          enable_material: "off",
          enable_sort: "off",
        },
      });
      try {
        const db = await Effect.runPromise(makeDatabaseClient(rescanningPool));
        for (let index = 0; index < 30; index += 1) {
          await insertCheckout({
            attemptState: "paid",
            refundState: "required",
          });
        }
        const limit = 25;

        const batch = await Effect.runPromise(
          Effect.gen(function* () {
            const repository = yield* PaymentRefundRepository;
            const checkedAt = Temporal.Now.instant();
            return yield* repository.claimRefundChecks({
              providers: ["nexi"],
              limit,
              checkedAt,
              lastCheckedBefore: checkedAt,
              recentPaymentsSince,
            });
          }).pipe(
            Effect.provide(PaymentRefundRepository.Default),
            Effect.provide(
              Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.make(db))
            )
          )
        );

        expect(batch).toHaveLength(limit);
      } finally {
        await rescanningPool.close();
      }
    });

    test("records a refund total that only grows", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "required",
      });

      expect(await record(paymentAttemptId, 10_000)).toBe("recorded");
      expect(await record(paymentAttemptId, 10_000)).toBe("unchanged");
      expect(await record(paymentAttemptId, 5000)).toBe("unchanged");
      expect(await readAttempt(paymentAttemptId)).toMatchObject({
        refundState: "refunded",
        refundedAmountValue: 10_000,
      });

      const laterRefundAt = Temporal.Instant.from("2026-10-06T09:00:00Z");
      expect(await record(paymentAttemptId, 29_000, laterRefundAt)).toBe(
        "recorded"
      );
      const attempt = await readAttempt(paymentAttemptId);
      expect(attempt?.refundedAmountValue).toBe(29_000);
      expect(attempt?.refundedAt?.equals(laterRefundAt)).toBe(true);
    });

    test("keeps a partial refund required until Nexi reaches the amount owed", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "required",
        refundTargetValue: 19_334,
      });

      expect(await record(paymentAttemptId, 10_000)).toBe("below_target");
      expect(await readAttempt(paymentAttemptId)).toMatchObject({
        refundState: "required",
        refundTargetValue: 19_334,
        refundedAmountValue: 10_000,
      });
      expect(await record(paymentAttemptId, 5000)).toBe("below_target");
      expect((await readAttempt(paymentAttemptId))?.refundedAmountValue).toBe(
        10_000
      );

      expect(await record(paymentAttemptId, 19_334)).toBe("recorded");
      expect(await readAttempt(paymentAttemptId)).toMatchObject({
        refundState: "refunded",
        refundTargetValue: 19_334,
        refundedAmountValue: 19_334,
      });
    });

    test("keeps a full withdrawal's refund required until Nexi refunds all of it", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "required",
        refundTargetValue: 29_000,
      });

      expect(await record(paymentAttemptId, 2900)).toBe("below_target");
      expect((await readAttempt(paymentAttemptId))?.refundState).toBe(
        "required"
      );
      expect(await record(paymentAttemptId, 29_000)).toBe("recorded");
      expect((await readAttempt(paymentAttemptId))?.refundState).toBe(
        "refunded"
      );
    });

    test("settles an owed refund without a target on any successful refund", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "required",
      });

      expect(await record(paymentAttemptId, 1000)).toBe("recorded");
      expect((await readAttempt(paymentAttemptId))?.refundState).toBe(
        "refunded"
      );
    });

    test("accepts a refund reported for a paid attempt nobody marked for refund", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "not_required",
      });

      expect(await record(paymentAttemptId, 29_000)).toBe("recorded");
      expect((await readAttempt(paymentAttemptId))?.refundState).toBe(
        "refunded"
      );
    });

    test("does not record a refund on an attempt that was never paid locally", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "expired",
        refundState: "not_required",
      });

      expect(await record(paymentAttemptId, 29_000)).toBe("not_applicable");
      expect(await readAttempt(paymentAttemptId)).toMatchObject({
        refundState: "not_required",
        refundedAmountValue: null,
        refundedAt: null,
      });
    });

    test("stores soleRefundAmountValue and soleRefundedAt only for a first sole provider refund and clears them when a larger refund arrives", async () => {
      const paymentAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "not_required",
      });
      const firstAt = Temporal.Instant.from("2026-10-05T08:30:00.123456789Z");
      const secondAt = Temporal.Instant.from("2026-10-06T09:00:00Z");

      expect(
        await run((repository) =>
          repository.recordRefund({
            id: paymentAttemptId,
            refundedAmountValue: 10_000,
            refundedAt: firstAt,
            recordedAt: firstAt,
            soleProviderRefund: true,
          })
        )
      ).toBe("recorded");
      const firstAttempt = await readAttempt(paymentAttemptId);
      expect(firstAttempt).toMatchObject({
        refundState: "refunded",
        refundedAmountValue: 10_000,
        soleRefundAmountValue: 10_000,
      });
      expect(firstAttempt?.refundedAt).not.toBeNull();
      expect(
        firstAttempt?.refundedAt !== null &&
          firstAttempt?.soleRefundedAt?.equals(firstAttempt.refundedAt)
      ).toBe(true);

      // Second larger refund clears both sole-refund columns even if caller passes soleProviderRefund: true
      expect(
        await run((repository) =>
          repository.recordRefund({
            id: paymentAttemptId,
            refundedAmountValue: 15_000,
            refundedAt: secondAt,
            recordedAt: secondAt,
            soleProviderRefund: true,
          })
        )
      ).toBe("recorded");
      expect(await readAttempt(paymentAttemptId)).toMatchObject({
        refundState: "refunded",
        refundedAmountValue: 15_000,
        soleRefundAmountValue: null,
        soleRefundedAt: null,
      });

      // A refund without soleProviderRefund leaves both sole-refund columns null
      const pollAttemptId = await insertCheckout({
        attemptState: "paid",
        refundState: "not_required",
      });
      expect(
        await run((repository) =>
          repository.recordRefund({
            id: pollAttemptId,
            refundedAmountValue: 10_000,
            refundedAt: secondAt,
            recordedAt: secondAt,
            soleProviderRefund: false,
          })
        )
      ).toBe("recorded");
      expect(await readAttempt(pollAttemptId)).toMatchObject({
        refundState: "refunded",
        refundedAmountValue: 10_000,
        soleRefundAmountValue: null,
        soleRefundedAt: null,
      });

      // CHECK constraint requires both sole-refund columns to be set together or both null
      await expect(
        Effect.runPromise(
          testDatabase.db
            .update(paymentAttempts)
            .set({ soleRefundAmountValue: 10_000, soleRefundedAt: null })
            .where(eq(paymentAttempts.id, pollAttemptId))
        )
      ).rejects.toThrow();
      await expect(
        Effect.runPromise(
          testDatabase.db
            .update(paymentAttempts)
            .set({ soleRefundAmountValue: null, soleRefundedAt: secondAt })
            .where(eq(paymentAttempts.id, pollAttemptId))
        )
      ).rejects.toThrow();
    });
  }
);
