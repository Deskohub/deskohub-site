import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, mock, test } from "bun:test";
import {
  type DotyposReservation,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { latePaymentMoneyAnswering } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-money.test-utils";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { normalizedCoworkReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { eq } from "drizzle-orm";
import { Deferred, Effect, Layer, Schema } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  paymentAttempts,
  reservationPaymentWindows,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "@/db/schema";
import { CustomerAccountLinkRepository } from "@/features/account/backend/customer-account-link.repository";
import { makeAccountingDocumentSnapshot } from "@/features/accounting/accounting-document-snapshot";
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import type { PaymentAttemptId } from "@/features/checkout/checkout-identifiers";
import { buildCoworkReservationQuote } from "@/features/checkout/checkout-quote.test-utils";
import { makeDiscountCommitment } from "@/features/discounts/commitment";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { ReservationAuthorizationService } from "@/features/reservation/backend/reservation-authorization.service";
import {
  WorkspaceAvailabilityService,
  WorkspaceTableUnavailableError,
} from "@/features/reservation/backend/workspace-availability.service";
import {
  dotyposCreatedReservationFixture,
  dotyposHoldFixture,
} from "@/features/reservation/backend/workspace-reservation.test-utils";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { ReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.service";
import { unusedTeamTableHolds } from "@/features/team-table/backend/team-table-services.test-utils";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { TestSealedStateKeys } from "@/shared/testing/sealed-state-keys.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { PaymentRetryHoldService } from "../holds/payment-retry-hold.service";
import { ReservationHoldCleanupScheduleService } from "../holds/reservation-hold-cleanup-queue.service";
import { UnpaidHoldRelease } from "../holds/unpaid-hold-release.service";
import { LatePaymentRecoveryService } from "../payment/late-payment-recovery.service";
import type { RetriedPaymentAttempt } from "../payment/payment-provider";
import { AttemptPromotionCodesRepository } from "../repositories/attempt-promotion-codes.repository";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { WorkspaceTableAssignmentService } from "../reservation/workspace-table-assignment.service";
import {
  CheckoutPaymentRetryService,
  type PaymentRetryPreparation,
} from "./checkout-payment-retry.service";
import { CheckoutPricingService } from "./checkout-pricing.service";
import {
  paymentPricingFrom,
  type RepricedPayment,
} from "./checkout-pricing.service.mock";
import {
  PayableCheckout,
  payableCheckoutFromReservations,
} from "./payable-checkout.service";
import { PaymentRetryProviderCheck } from "./payment-retry-provider-check";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const details = { entryTier: "open-space", coffee: true } as const;
const customerEmail = testEmailAddress("payment-retry");
const quote = buildCoworkReservationQuote(details);
const commitmentFor = (firstServiceDate: string) =>
  makeDiscountCommitment({
    product: { kind: "cowork", tier: details.entryTier },
    firstServiceDate,
    applications: [],
  });
const commitment = commitmentFor("2099-01-01");

const minutesFromNow = (minutes: number) =>
  Temporal.Now.instant().add({ minutes });

const snapshotFor = (reservation: WorkspaceReservationRow, date: string) =>
  makeAccountingDocumentSnapshot({
    workspaceReservationId: reservation.id,
    dotyposReservationId: requireValue(
      reservation.dotyposReservationId,
      "Dotypos reservation"
    ),
    dotyposCustomerId: requireValue(
      reservation.dotyposCustomerId,
      "Dotypos customer"
    ),
    locale: "en-US",
    prepared: {
      kind: "cowork",
      reservation: Schema.decodeSync(normalizedCoworkReservationOrderSchema)({
        kind: "cowork",
        ...details,
        date,
        name: "Ada Lovelace",
        email: customerEmail,
        phone: "+420700000000",
        billing: { purpose: "personal", invoice: "none" },
      }),
      quote,
    },
  });

describe.skipIf(!testDatabase)(
  "CheckoutPaymentRetryService.prepare on Postgres",
  () => {
    if (!testDatabase) return;
    const { db } = testDatabase;
    const created: WorkspaceReservationId[] = [];

    afterAll(async () => {
      for (const statement of [
        "delete from late_payment_recoveries where workspace_reservation_id = any($1)",
        "update workspace_reservations set active_payment_attempt_id = null where id = any($1)",
        // Snapshots may only be deleted once their attempt is terminal.
        "update payment_attempts set state = 'expired', failure_code = 'synthetic_cleanup', refund_state = 'not_required', refund_target_value = null where workspace_reservation_id = any($1)",
        "delete from accounting_document_snapshots where workspace_reservation_id = any($1)",
        "delete from payment_attempts where workspace_reservation_id = any($1)",
        "delete from workspace_reservations where id = any($1)",
      ]) {
        await testDatabase.pool.query(statement, [created]);
      }
    });

    const repositories = Layer.mergeAll(
      WorkspaceReservationRepository.Default,
      PaymentAttemptRepository.Default,
      LatePaymentRecoveryRepository.Default,
      AttemptPromotionCodesRepository.Default,
      QrPaymentRepository.Default,
      testAccountingStorage(
        testDatabase.layer,
        AccountingSnapshotKeyService.Default
      )
    ).pipe(Layer.provideMerge(testDatabase.layer));
    const lifecycle = PaymentLifecycleRepository.Default.pipe(
      Layer.provide(repositories)
    );

    const run = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        Layer.Success<typeof repositories> | PaymentLifecycleRepository
      >
    ) =>
      effect.pipe(
        Effect.provide(Layer.merge(repositories, lifecycle)),
        Effect.runPromise
      );

    const orderOf = (id: WorkspaceReservationId) =>
      run(
        db
          .select()
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, id))
      ).then(([order]) => requireValue(order, "order"));

    const attemptsOf = (id: WorkspaceReservationId) =>
      run(
        db
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.workspaceReservationId, id))
      );

    const startPayment = (
      order: WorkspaceReservationRow,
      options: {
        readonly date?: string;
        readonly retriedAttempt?: RetriedPaymentAttempt;
      } = {}
    ) =>
      Effect.flatMap(PaymentLifecycleRepository, (payments) =>
        payments.createPendingProviderAttempt({
          provider: "nexi",
          orderId: standaloneReservationOrderId(order.id),
          providerOrderId: NexiOrderIdSchema.make(
            `order-${crypto.randomUUID()}`
          ),
          amount: quote.payment.expectedPrice,
          commitment: commitmentFor(options.date ?? "2099-01-01"),
          locale: "en-US",
          accountingSnapshot: snapshotFor(order, options.date ?? "2099-01-01"),
          ...(options.retriedAttempt && {
            retriedAttempt: options.retriedAttempt,
          }),
        })
      );

    /** An order whose first card payment expired unpaid, with `overrides`. */
    const orderToRetry = async (
      overrides: Partial<typeof workspaceReservations.$inferInsert> = {},
      date?: string
    ) => {
      const held = await run(
        workspaceFixtures(db).reservation({
          stage: { reservation: "held" },
          details: { kind: "cowork", ...details },
        })
      );
      created.push(held.id);
      const attempt = await run(startPayment(held, date ? { date } : {}));
      await run(
        Effect.flatMap(PaymentLifecycleRepository, (payments) =>
          payments.markTerminal({
            id: attempt.id,
            orderId: standaloneReservationOrderId(held.id),
            state: "expired",
            ...unpaidOutcomeColumns("abandoned"),
          })
        )
      );
      await run(
        db
          .update(workspaceReservations)
          .set({ ...overrides, updatedAt: Temporal.Now.instant() })
          .where(eq(workspaceReservations.id, held.id))
      );
      return { id: held.id, attemptId: attempt.id };
    };
    type RetriedOrder = Awaited<ReturnType<typeof orderToRetry>>;

    /** What hold cleanup leaves of an order nobody paid in time. */
    const releasedHold = () => ({
      reservationState: "cancelled" as const,
      cancellationCause: "hold_expired" as const,
      reservationCancelledAt: Temporal.Now.instant(),
      reservationHoldExpiresAt: minutesFromNow(-5),
    });

    const recordLatePayment = (order: RetriedOrder) =>
      Effect.flatMap(LatePaymentRecoveryRepository, (recoveries) =>
        recoveries.start({
          paymentAttemptId: order.attemptId,
          workspaceReservationId: order.id,
          providerStatus: "EXECUTED",
          verifiedPaidAt: Temporal.Now.instant(),
        })
      );

    /** The retry over real records and a Dotypos that remembers its holds. */
    const makeRetry = (
      options: {
        readonly spotTaken?: true;
        readonly passesOpen?: false;
        readonly whileAskingTheBank?: Effect.Effect<unknown, unknown>;
        readonly whileBooking?: Effect.Effect<unknown, unknown>;
        readonly reprice?: (quote: RepricedPayment["quote"]) => RepricedPayment;
      } = {}
    ) => {
      const booked = new Map<string, DotyposReservation>();
      const createReservation = mock<
        typeof DotyposService.Service.createReservation
      >((input) =>
        Effect.gen(function* () {
          const record = dotyposCreatedReservationFixture(
            DotyposReservationIdSchema.make(`dotypos-${crypto.randomUUID()}`),
            input
          );
          booked.set(record.id, record);
          yield* (options.whileBooking ?? Effect.void).pipe(Effect.orDie);
          return record;
        })
      );
      const cancelReservation = mock((id: string) =>
        Effect.sync(() => {
          booked.delete(id);
        })
      );
      const fulfill = mock(() => Effect.void);
      const dotypos = Layer.mock(DotyposService, {
        createReservation,
        cancelReservation,
        getReservationStatus: () => Effect.succeed("NEW" as const),
        listActiveReservationsOverlapping: () =>
          Effect.sync(() => [...booked.values()]),
        getReservationWithoutCustomer: (id) =>
          Effect.succeed(dotyposHoldFixture(id)),
        getCustomer: (id) =>
          Effect.succeedSome(
            dotyposCustomerFixture(id, {
              firstName: "Ada",
              lastName: "Lovelace",
              email: customerEmail,
              phone: "+420700000000",
            })
          ),
      });
      const booking = Layer.mergeAll(
        repositories,
        dotypos,
        WorkspaceDatabaseAdvisoryLock.makeLayer(testDatabase.databasePool),
        CoworkPassesReleaseGate.fromDecision(options.passesOpen ?? true),
        Layer.mock(WorkspaceAvailabilityService, {
          ensureAvailable: () =>
            options.spotTaken
              ? Effect.fail(
                  new WorkspaceTableUnavailableError({
                    date: "2099-01-01",
                    reservation: { kind: "cowork", entryTier: "open-space" },
                  })
                )
              : Effect.void,
        }),
        Layer.mock(WorkspaceTableAssignmentService, {
          assignTableId: () =>
            Effect.succeed(DotyposTableIdSchema.make("table-id")),
        }),
        Layer.mock(ReservationHoldCleanupScheduleService, {
          enqueueCleanup: () => Effect.void,
        }),
        Layer.mock(ReservationFulfillment, {
          run: fulfill,
        }),
        TestSealedStateKeys
      );
      const withRelease = UnpaidHoldRelease.Default.pipe(
        Layer.provideMerge(booking)
      );
      const layer = Layer.mergeAll(
        CheckoutPaymentRetryService.Default.pipe(
          Layer.provide(
            PaymentRetryHoldService.Default.pipe(
              Layer.provide(unusedTeamTableHolds)
            )
          ),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ReservationAuthorizationService, {
                authorize: () => Effect.succeed(true),
              }),
              Layer.mock(ReservationInvitees, {
                findBookedPeople: () => Effect.succeedNone,
              }),
              Layer.mock(CustomerAccountLinkRepository, {
                find: () => Effect.succeed(null),
              }),
              Layer.mock(PaymentRetryProviderCheck, {
                check: () =>
                  (options.whileAskingTheBank ?? Effect.void).pipe(
                    Effect.orDie,
                    Effect.as("ended_unpaid" as const)
                  ),
              }),
              Layer.mock(
                CheckoutPricingService,
                paymentPricingFrom((input) =>
                  Effect.succeed(
                    options.reprice?.(input.quote) ?? {
                      quote: input.quote,
                      commitment,
                    }
                  )
                )
              )
            )
          )
        ),
        LatePaymentRecoveryService.Default.pipe(
          Layer.provide(unusedTeamTableHolds),
          Layer.provide(latePaymentMoneyAnswering())
        ),
        payableCheckoutFromReservations
      ).pipe(Layer.provideMerge(withRelease));
      const runRetry = <A, E>(
        effect: Effect.Effect<A, E, Layer.Success<typeof layer>>
      ) => effect.pipe(Effect.provide(layer), Effect.runPromise);
      const prepare = (order: RetriedOrder) =>
        Effect.flatMap(CheckoutPaymentRetryService, (retry) =>
          retry.prepare({ orderId: order.id, locale: "en-US" })
        );
      return {
        booked,
        createReservation,
        cancelReservation,
        fulfill,
        prepare: (order: RetriedOrder) => runRetry(prepare(order)),
        prepareTwice: (order: RetriedOrder) =>
          runRetry(
            Effect.all([prepare(order), prepare(order)], { concurrency: 2 })
          ),
        openPayPage: (preparation: PaymentRetryPreparation) =>
          runRetry(
            Effect.flatMap(PayableCheckout, (checkout) =>
              checkout.open({
                payStateToken: ready(preparation).payState.freshPayStateToken,
                page: { locale: "en-US" },
              })
            )
          ),
        recover: (paymentAttemptId: PaymentAttemptId) =>
          runRetry(
            Effect.flatMap(LatePaymentRecoveryService, (service) =>
              service.recover({ paymentAttemptId })
            )
          ),
      };
    };

    const ready = (preparation: PaymentRetryPreparation) => {
      if (preparation.state !== "ready") {
        throw new Error(
          `Expected a ready retry, got ${JSON.stringify(preparation)}`
        );
      }
      return preparation;
    };

    /** Starts the payment a prepared retry's Pay page submits. */
    const payAgain = async (
      retry: ReturnType<typeof makeRetry>,
      order: RetriedOrder,
      preparation: PaymentRetryPreparation
    ) => {
      const opened = await retry.openPayPage(preparation);
      return run(
        startPayment(await orderOf(order.id), {
          retriedAttempt: requireValue(
            opened.retriedAttempt,
            "retried attempt"
          ),
        })
      );
    };

    test("keeps a live hold without booking again", async () => {
      const order = await orderToRetry();
      const before = await orderOf(order.id);
      const retry = makeRetry();

      ready(await retry.prepare(order));

      expect(retry.createReservation).not.toHaveBeenCalled();
      expect((await orderOf(order.id)).dotyposReservationId).toBe(
        before.dotyposReservationId
      );
    });

    test("books a hold cleanup released again, and its Pay page starts the payment", async () => {
      const order = await orderToRetry(releasedHold());
      const retry = makeRetry();

      const prepared = await retry.prepare(order);

      const [hold] = retry.booked.keys();
      expect(retry.booked.size).toBe(1);
      expect(await orderOf(order.id)).toMatchObject({
        reservationState: "held",
        cancellationCause: null,
        dotyposReservationId: hold,
        activePaymentAttemptId: null,
      });
      const attempt = await payAgain(retry, order, prepared);
      expect(await orderOf(order.id)).toMatchObject({
        paymentState: "pending",
        activePaymentAttemptId: attempt.id,
      });
    });

    test("books nothing when the released spot is no longer free", async () => {
      const order = await orderToRetry(releasedHold());
      const retry = makeRetry({ spotTaken: true });

      expect(await retry.prepare(order)).toEqual({ state: "spot_unavailable" });

      expect(retry.createReservation).not.toHaveBeenCalled();
      expect(await orderOf(order.id)).toMatchObject({
        reservationState: "cancelled",
        cancellationCause: "hold_expired",
      });
    });

    test("gives two retries pressed at once the same single hold", async () => {
      const order = await orderToRetry(releasedHold());
      let asking = 0;
      const bothAsking = Deferred.makeUnsafe<void>();
      const retry = makeRetry({
        // Neither goes on to the hold before both have read the order.
        whileAskingTheBank: Effect.suspend(() => {
          asking += 1;
          return asking === 2
            ? Deferred.succeed(bothAsking, undefined)
            : Deferred.await(bothAsking);
        }),
      });

      const prepared = await retry.prepareTwice(order);

      for (const preparation of prepared) ready(preparation);
      expect(asking).toBe(2);
      expect(retry.createReservation).toHaveBeenCalledTimes(1);
      expect(retry.cancelReservation).not.toHaveBeenCalled();
      expect([...retry.booked.keys()]).toEqual([
        requireValue(
          (await orderOf(order.id)).dotyposReservationId,
          "Dotypos hold"
        ),
      ]);
    });

    test("admits only one payment of two prepared retries", async () => {
      const order = await orderToRetry(releasedHold());
      const retry = makeRetry();
      const [first, second] = await retry.prepareTwice(order);
      const secondPage = await retry.openPayPage(second);

      const paying = await payAgain(retry, order, first);

      await expect(
        run(
          startPayment(await orderOf(order.id), {
            retriedAttempt: requireValue(
              secondPage.retriedAttempt,
              "retried attempt"
            ),
          })
        )
      ).rejects.toMatchObject({ _tag: "PaymentLifecycleStateError" });
      expect((await orderOf(order.id)).activePaymentAttemptId).toBe(paying.id);
    });

    test.each([
      ["rose", 1000],
      ["fell", -1000],
    ] as const)(
      "asks to accept a price that %s since the released hold",
      async (_change, difference) => {
        const order = await orderToRetry(releasedHold());
        const changed = {
          ...quote.payment.expectedPrice,
          value: quote.payment.expectedPrice.value + difference,
        };
        const retry = makeRetry({
          reprice: (signed) => ({
            quote: {
              ...signed,
              fingerprint: "repriced",
              payment: { ...signed.payment, expectedPrice: changed },
            },
            commitment,
          }),
        });

        const prepared = ready(await retry.prepare(order));

        expect(prepared.checkout.changedKeys).toBeDefined();
        const { state } = await retry.openPayPage(prepared);
        expect(state.changedKeys).toEqual(prepared.checkout.changedKeys);
        expect(state.acceptedTotal).toEqual(changed);
      }
    );

    describe("an order covered by an Entry pack", () => {
      /**
       * A released order and the pack its entry went back to; `usedSameDay`
       * spends that pack on another booking of the order's date.
       */
      const withEntryPack = async (
        input: {
          readonly pack: "active" | "cancelled";
          readonly usedSameDay?: true;
        },
        check: (order: RetriedOrder) => Promise<void>
      ) => {
        // Its own holder: one entry a day counts across all a holder's packs.
        const holder = await run(workspaceFixtures(db).customerAccount({}));
        const ofHolder = { ...releasedHold(), authorAccountId: holder };
        const order = await orderToRetry(ofHolder);
        const packId = crypto.randomUUID();
        const { pool } = testDatabase;
        await pool.query(
          `insert into orders
            (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at)
            values ($1, 'pass-purchase', 'fixture-buyer', 'paid', 'not_started', now())`,
          [packId]
        );
        const claim = (id: WorkspaceReservationId, status: string) =>
          pool.query(
            `insert into pass_entry_claims (reservation_id, pass_id, date, status)
              values ($1, $2, '2099-01-01', $3)`,
            [id, packId, status]
          );
        try {
          await pool.query(
            `insert into pass_purchases
              (id, buyer_account_id, holder_account_id, product, tier, entry_count, status, valid_from, valid_until, quote, locale, created_at)
              values ($1, $2, $2, 'entry-pack', 'open-space', 5, $3, '2098-12-01', '2099-07-01', '{}', 'en-US', now())`,
            [packId, holder, input.pack]
          );
          await claim(order.id, "released");
          if (input.usedSameDay) {
            await claim((await orderToRetry(ofHolder)).id, "reserved");
          }
          await check(order);
        } finally {
          for (const statement of [
            "delete from pass_entry_claims where pass_id = $1",
            "delete from pass_purchases where id = $1",
            "delete from orders where id = $1",
          ]) {
            await pool.query(statement, [packId]);
          }
        }
      };

      test("takes the entry again with the spot", () =>
        withEntryPack({ pack: "active" }, async (order) => {
          const retry = makeRetry();

          ready(await retry.prepare(order));

          expect(retry.booked.size).toBe(1);
          const { rows } = await testDatabase.pool.query(
            "select status from pass_entry_claims where reservation_id = $1",
            [order.id]
          );
          expect(rows).toEqual([{ status: "reserved" }]);
        }));

      test.each([
        { name: "was cancelled", pack: { pack: "cancelled" }, gate: {} },
        {
          name: "was used that day",
          pack: { pack: "active", usedSameDay: true },
          gate: {},
        },
        {
          name: "can't be used while passes are off",
          pack: { pack: "active" },
          gate: { passesOpen: false },
        },
      ] as const)(
        "books nothing and never says the free spot is gone when the pack $name",
        ({ pack, gate }) =>
          withEntryPack(pack, async (order) => {
            const retry = makeRetry(gate);

            expect(await retry.prepare(order)).toEqual({
              state: "not_retryable",
              reason: "details_unavailable",
            });

            expect(retry.createReservation).not.toHaveBeenCalled();
            expect(await orderOf(order.id)).toMatchObject({
              reservationState: "cancelled",
              cancellationCause: "hold_expired",
            });
          })
      );
    });

    describe("a late payment of the first attempt", () => {
      test("refuses the retry and books nothing", async () => {
        const order = await orderToRetry(releasedHold());
        await run(recordLatePayment(order));
        const retry = makeRetry();

        expect(await retry.prepare(order)).toEqual({
          state: "not_retryable",
          reason: "late_payment",
        });
        expect(retry.createReservation).not.toHaveBeenCalled();
      });

      test("keeps the reservation, and is the only payment, when it arrives while the spot is booked again", async () => {
        const order = await orderToRetry(releasedHold());
        const retry = makeRetry({
          whileBooking: recordLatePayment(order).pipe(
            Effect.provide(repositories)
          ),
        });

        expect(await retry.prepare(order)).toEqual({
          state: "not_retryable",
          reason: "late_payment",
        });
        // The retry gives back the hold it had just booked.
        expect(retry.booked.size).toBe(0);

        const recovery = makeRetry();
        expect(await recovery.recover(order.attemptId)).toBe("recovered");
        expect(recovery.booked.size).toBe(1);
        expect(recovery.fulfill).toHaveBeenCalledTimes(1);
        expect(await recovery.prepare(order)).toEqual({
          state: "not_retryable",
          reason: "paid",
        });
        expect(await attemptsOf(order.id)).toMatchObject([
          { id: order.attemptId, state: "paid", refundState: "not_required" },
        ]);
      });

      test("is refunded and blocks a second payment when it arrives before the prepared retry pays", async () => {
        const order = await orderToRetry(releasedHold());
        const retry = makeRetry();
        const prepared = ready(await retry.prepare(order));
        const { retriedAttempt } = await retry.openPayPage(prepared);

        await run(recordLatePayment(order));
        const row = await orderOf(order.id);
        const payPrepared = () =>
          run(
            startPayment(row, {
              retriedAttempt: requireValue(retriedAttempt, "retried attempt"),
            })
          );

        await expect(payPrepared()).rejects.toMatchObject({
          _tag: "PaymentLifecycleStateError",
        });
        expect(await retry.recover(order.attemptId)).toBe("refund_required");
        await expect(payPrepared()).rejects.toMatchObject({
          _tag: "PaymentLifecycleStateError",
        });
        expect(await attemptsOf(order.id)).toMatchObject([
          { id: order.attemptId, refundState: "required" },
        ]);
      });

      test("is refunded while the retry's own payment is kept", async () => {
        const order = await orderToRetry(releasedHold());
        const retry = makeRetry();
        const attempt = await payAgain(
          retry,
          order,
          await retry.prepare(order)
        );

        await run(recordLatePayment(order));
        expect(await retry.recover(order.attemptId)).toBe("refund_required");
        await run(
          Effect.flatMap(PaymentLifecycleRepository, (payments) =>
            payments.markPaid({
              id: attempt.id,
              orderId: standaloneReservationOrderId(order.id),
              paidAt: Temporal.Now.instant(),
            })
          )
        );

        const kept = (await attemptsOf(order.id)).filter(
          ({ state, refundState }) =>
            state === "paid" && refundState === "not_required"
        );
        expect(kept.map(({ id }) => id)).toEqual([attempt.id]);
        expect(await orderOf(order.id)).toMatchObject({
          paymentState: "paid",
          activePaymentAttemptId: attempt.id,
        });
      });
    });

    describe("says the true reason", () => {
      const otherReservation = async (
        checkoutSessionKey: WorkspaceReservationRow["checkoutSessionKey"],
        reservation: "held" | "cancelled"
      ) => {
        const other = await run(
          workspaceFixtures(db).reservation({
            stage: { reservation },
            overrides: { checkoutSessionKey },
          })
        );
        created.push(other.id);
      };

      const superseded = () => ({
        ...releasedHold(),
        cancellationCause: "checkout_superseded" as const,
      });

      test("for an order an operator cancelled", async () => {
        const order = await orderToRetry({
          ...releasedHold(),
          cancellationCause: "operator",
        });

        expect(await makeRetry().prepare(order)).toEqual({
          state: "not_retryable",
          reason: "reservation_cancelled",
        });
      });

      test("for an order whose edit booked nothing new", async () => {
        const order = await orderToRetry(superseded());
        const retry = makeRetry();

        expect(await retry.prepare(order)).toEqual({
          state: "not_retryable",
          reason: "reservation_cancelled",
        });
        expect(retry.createReservation).not.toHaveBeenCalled();
      });

      test.each([
        {
          successor: "held",
          overrides: superseded,
          reason: "superseded",
        },
        {
          successor: "cancelled",
          overrides: superseded,
          reason: "reservation_cancelled",
        },
        { successor: "held", overrides: releasedHold, reason: "superseded" },
      ] as const)(
        "for an order a newer booking ($successor) replaced",
        async ({ successor, overrides, reason }) => {
          const order = await orderToRetry(overrides());
          const { checkoutSessionKey } = await orderOf(order.id);
          await otherReservation(checkoutSessionKey, successor);
          const retry = makeRetry();

          expect(await retry.prepare(order)).toEqual({
            state: "not_retryable",
            reason,
          });
          expect(retry.createReservation).not.toHaveBeenCalled();
        }
      );

      test("for a paid order", async () => {
        const order = await orderToRetry({
          paymentState: "paid",
          paidAt: Temporal.Now.instant(),
        });

        expect(await makeRetry().prepare(order)).toEqual({
          state: "not_retryable",
          reason: "paid",
        });
      });

      test("for a reservation that ended", async () => {
        const order = await orderToRetry(releasedHold(), "2020-01-01");

        expect(await makeRetry().prepare(order)).toEqual({
          state: "not_retryable",
          reason: "reservation_ended",
        });
      });

      test("for an order released after an unfinished bank step, without asking the bank", async () => {
        const order = await orderToRetry(releasedHold());
        await run(
          db
            .update(paymentAttempts)
            .set(unpaidOutcomeColumns("bank_step_unfinished"))
            .where(eq(paymentAttempts.id, order.attemptId))
        );
        const askTheBank = mock(() => Effect.void);
        const retry = makeRetry({
          whileAskingTheBank: Effect.suspend(askTheBank),
        });

        expect(await retry.prepare(order)).toEqual({
          state: "not_retryable",
          reason: "details_unavailable",
        });
        expect(askTheBank).not.toHaveBeenCalled();
        expect(retry.createReservation).not.toHaveBeenCalled();
      });

      test("for an order payable by QR and card in one window", async () => {
        const order = await orderToRetry(releasedHold());
        await run(
          db.insert(reservationPaymentWindows).values({
            orderId: standaloneReservationOrderId(order.id),
            accountKey: "synthetic-account",
            expiresAt: minutesFromNow(-5),
            cardAttemptId: order.attemptId,
          })
        );
        const retry = makeRetry();

        expect(await retry.prepare(order)).toEqual({
          state: "not_retryable",
          reason: "details_unavailable",
        });
        expect(retry.createReservation).not.toHaveBeenCalled();
      });

      /** What another tab, the bank or an operator did during the bank check. */
      test.each([
        {
          name: "another tab started the payment",
          reason: "payment_in_progress",
          change: (order: RetriedOrder) =>
            Effect.flatMap(WorkspaceReservationRepository, (reservations) =>
              reservations.releaseRetriedAttempt({
                id: order.id,
                retriedAttemptId: order.attemptId,
                heldUntilAfter: Temporal.Now.instant(),
              })
            ).pipe(
              Effect.flatMap(() => Effect.promise(() => orderOf(order.id))),
              Effect.flatMap((row) => startPayment(row))
            ),
        },
        {
          name: "the earlier payment arrived",
          reason: "late_payment",
          change: recordLatePayment,
        },
        {
          name: "an operator cancelled the reservation",
          reason: "reservation_cancelled",
          change: (order: RetriedOrder) =>
            db
              .update(workspaceReservations)
              .set({ ...releasedHold(), cancellationCause: "operator" })
              .where(eq(workspaceReservations.id, order.id)),
        },
      ] as const)(
        "when $name while this retry asked the bank",
        async ({ reason, change }) => {
          const order = await orderToRetry();
          const retry = makeRetry({
            whileAskingTheBank: change(order).pipe(
              Effect.provide(Layer.merge(repositories, lifecycle))
            ),
          });

          expect(await retry.prepare(order)).toEqual({
            state: "not_retryable",
            reason,
          });
          expect(retry.createReservation).not.toHaveBeenCalled();
        }
      );
    });
  }
);
