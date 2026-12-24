import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema, DotyposService } from "@deskohub/dotypos";
import {
  type NexiMoneyAnswer,
  nexiAnswering,
  nexiMoneyAnswers,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-order-answers.test-utils";
import { PaymentRefundService } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-refund.service";
import {
  isProviderPaymentAttempt,
  PaymentAttemptRepository,
} from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-attempt.repository";
import { PaymentRefundRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-refund.repository";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  latePaymentRecoveries,
  paymentAttempts,
  reservationPaymentWindows,
  workspaceReservations,
} from "@/db/schema";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { AdvisoryAvailabilityInventory } from "@/features/reservation/backend/availability-inventory";
import { ReservationRecords } from "@/features/reservation/backend/reservation-records";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import { dotyposHoldFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { NoReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.test-utils";
import { ReviewSandboxMock } from "@/features/review-accounts/backend/review-sandbox.service.mock";
import { dotyposCustomerFixture } from "@/shared/testing/dotypos-customer.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { CheckoutStatusService } from "../checkout/checkout-status.service";
import { observePaymentPagesAs } from "../checkout/payment-page-provider-status.test-utils";
import { PaidFulfillmentQueueService } from "../fulfillment/paid-fulfillment-queue.service";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { holdReleaseDotypos } from "../holds/hold-release-dotypos.test-utils";
import { ReservationHoldCleanupService } from "../holds/reservation-hold-cleanup.service";
import { UnpaidHoldRelease } from "../holds/unpaid-hold-release.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { WebhookEventRepository } from "../repositories/webhook-event.repository";
import { LatePaymentRecoveryQueueService } from "./late-payment-recovery-queue.service";
import { LatePaymentVerificationService } from "./late-payment-verification.service";
import { NexiWebhookService } from "./nexi-webhook.service";
import { withReservationPaymentHandlers } from "./order-payment-handlers.test-utils";
import { PaymentProvidersFromNexi } from "./payment-providers";
import { ProviderPaymentFinalizationService } from "./provider-payment-finalization.service";

const testDatabase = await connectWorkspacePostgresTestDatabase();

type Order = "card only" | "card or QR" | "QR started";

/** What one way of learning about a card payment made of its order. */
type Outcome =
  | "paid"
  | "ended"
  | "card ended"
  | "left by the customer"
  | "waits for staff"
  | "still open";

const cells: readonly (readonly [NexiMoneyAnswer, Outcome])[] = [
  ["declined", "ended"],
  ["cancelled by the customer", "left by the customer"],
  ["declined, then cancelled by the customer", "left by the customer"],
  ["without operations", "still open"],
  ["of an unknown result", "waits for staff"],
  ["of an unknown type", "waits for staff"],
  ["authorized", "waits for staff"],
  ["captured", "paid"],
  ["with a refund pending", "paid"],
  ["partly captured", "waits for staff"],
  ["voided", "ended"],
  ["voided after capture", "ended"],
  ["refunded", "ended"],
  ["refunded before settlement", "ended"],
  ["partly refunded", "waits for staff"],
  ["refunded by an unknown amount", "waits for staff"],
  ["wrong amount", "waits for staff"],
  ["wrong amount, refunded", "waits for staff"],
];

/** What a card payment that ended leaves of an order it could pay. */
const outcomeOn = (order: Order, outcome: Outcome): Outcome => {
  if (outcome === "left by the customer") {
    return order === "card only" ? "ended" : "card ended";
  }
  return outcome === "ended" && order === "QR started" ? "card ended" : outcome;
};

const orders: readonly Order[] = ["card only", "card or QR", "QR started"];

describe.skipIf(!testDatabase)(
  "what a held booking makes of its card payment, on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db } = testDatabase;
    const run = <A>(effect: Effect.Effect<A, unknown>) =>
      Effect.runPromise(effect);

    const insertBooking = async (order: Order) => {
      const startedAt = Temporal.Now.instant().round("millisecond");
      const holdExpiresAt = startedAt.add({ minutes: 30 });
      const { id: reservationId } = await run(
        workspaceFixtures(db).reservation({
          stage: { reservation: "held", payment: "pending" },
          overrides: { reservationHoldExpiresAt: holdExpiresAt },
        })
      );
      const orderId = standaloneReservationOrderId(reservationId);
      const attemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
      const qrAttemptId = paymentAttemptIdSchema.make(`qr-${attemptId}`);
      const payment = {
        orderId,
        workspaceReservationId: reservationId,
        state: "pending" as const,
        amountValue: 35_000,
        amountExponent: 2,
        currency: "CZK",
      };
      await run(
        db.insert(paymentAttempts).values({
          ...payment,
          id: attemptId,
          provider: "nexi",
          providerOrderId: `order-${attemptId}`,
          securityToken: "synthetic-token",
          providerOrderCreatedAt: startedAt,
        })
      );
      if (order === "QR started") {
        await run(
          db.insert(paymentAttempts).values({
            ...payment,
            id: qrAttemptId,
            provider: "fio",
            providerOrderId: `reference-${attemptId}`,
          })
        );
      }
      await run(
        db
          .update(workspaceReservations)
          .set({ activePaymentAttemptId: attemptId })
          .where(eq(workspaceReservations.id, reservationId))
      );
      if (order !== "card only") {
        await run(
          db.insert(reservationPaymentWindows).values({
            orderId,
            expiresAt: holdExpiresAt,
            accountKey: "synthetic-account",
            cardAttemptId: attemptId,
            qrAttemptId: order === "QR started" ? qrAttemptId : null,
          })
        );
      }
      return { reservationId, orderId, attemptId, holdExpiresAt };
    };
    type Booking = Awaited<ReturnType<typeof insertBooking>>;

    const servicesFor = (money: NexiMoneyAnswer) => {
      const collaborators = Layer.mergeAll(
        WorkspaceReservationRepository.Default,
        LatePaymentRecoveryRepository.Default,
        PaymentAttemptRepository.Default,
        QrPaymentRepository.Default,
        WebhookEventRepository.Default,
        PaymentLifecycleRepository.Default.pipe(
          Layer.provide(Layer.mock(AccountingDocumentSnapshots, {}))
        ),
        recordCheckoutAnalytics().layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(testDatabase.databasePool),
        Layer.mock(
          DotyposService,
          holdReleaseDotypos({
            getReservationStatus: () => Effect.succeed("NEW" as const),
            cancelReservation: () => Effect.void,
          })
        ),
        Layer.mock(LatePaymentRecoveryQueueService, {
          enqueue: () => Effect.void,
        }),
        Layer.mock(PaidFulfillmentQueueService, {
          enqueue: () => Effect.void,
        }),
        Layer.mock(ReservationFulfillment, { run: () => Effect.void }),
        PaymentProvidersFromNexi.pipe(
          Layer.provide(nexiAnswering(() => nexiMoneyAnswers[money]))
        )
      ).pipe(Layer.provideMerge(testDatabase.layer));
      const handlers = collaborators.pipe(withReservationPaymentHandlers);
      const finalization = ProviderPaymentFinalizationService.Default.pipe(
        Layer.provide(handlers)
      );
      const refunds = PaymentRefundService.Default.pipe(
        Layer.provide(PaymentRefundRepository.Default),
        Layer.provide(collaborators)
      );
      return Layer.mergeAll(
        finalization,
        refunds,
        PaymentLifecycleRepository.Default.pipe(
          Layer.provide(Layer.mock(AccountingDocumentSnapshots, {})),
          Layer.provide(testDatabase.layer)
        ),
        ReservationHoldCleanupService.Default.pipe(
          Layer.provide(UnpaidHoldRelease.Default),
          Layer.provide(finalization),
          Layer.provide(collaborators)
        ),
        NexiWebhookService.Default.pipe(
          Layer.provide(refunds),
          Layer.provide(handlers)
        )
      );
    };

    const cleanUp = (booking: Booking, money: NexiMoneyAnswer) =>
      run(
        ReservationHoldCleanupService.pipe(
          Effect.flatMap((cleanup) =>
            cleanup.cancelOrderHold({
              orderId: booking.reservationId,
              holdExpiresAt: booking.holdExpiresAt,
              checkedAt: booking.holdExpiresAt.add({ hours: 48 }),
            })
          ),
          Effect.provide(servicesFor(money))
        )
      );

    /** The customer comes back from Nexi's card page to the order's status. */
    const returnFromCardPage = (booking: Booking, money: NexiMoneyAnswer) => {
      const customerId = DotyposCustomerIdSchema.make("synthetic-customer");
      const repositories = Layer.mergeAll(
        WorkspaceReservationRepository.Default,
        LatePaymentRecoveryRepository.Default,
        PaymentAttemptRepository.Default,
        QrPaymentRepository.Default
      ).pipe(Layer.provideMerge(testDatabase.layer));
      const records = ReservationRecords.Provider.pipe(
        Layer.provideMerge(
          Layer.mock(DotyposService, {
            listActiveReservationsOverlapping: () => Effect.succeed([]),
            getReservationWithoutCustomer: (id) =>
              Effect.succeed({
                ...dotyposHoldFixture(id),
                _customerId: customerId,
              }),
            getCustomer: () =>
              Effect.succeedSome(dotyposCustomerFixture(customerId)),
          })
        )
      );
      return run(
        CheckoutStatusService.pipe(
          Effect.flatMap((statuses) =>
            statuses.refreshStatus({
              orderId: booking.reservationId,
              returnOutcome: "cancel",
            })
          ),
          Effect.provide(
            CheckoutStatusService.Configured.pipe(
              Layer.provide(
                Layer.mergeAll(
                  servicesFor(money),
                  repositories,
                  records,
                  NoReservationInvitees,
                  observePaymentPagesAs("unknown").layer,
                  Layer.mock(LatePaymentVerificationService, {
                    startRecoveryIfSettled: () =>
                      Effect.succeed("not_applicable" as const),
                  }),
                  Layer.mock(AdvisoryAvailabilityInventory, {
                    tables: Effect.succeed([]),
                  }),
                  SeatingMapReleaseGate.fromDecision(false),
                  ReviewSandboxMock({})
                )
              )
            )
          )
        )
      );
    };

    const notify = (
      booking: Booking,
      money: NexiMoneyAnswer,
      operation = { type: "CAPTURE", result: "EXECUTED" }
    ) =>
      run(
        NexiWebhookService.pipe(
          Effect.flatMap((webhooks) =>
            webhooks.processNotification({
              eventId: crypto.randomUUID(),
              securityToken: "synthetic-token",
              operation: {
                orderId: `order-${booking.attemptId}`,
                operationId: "synthetic-operation",
                operationType: operation.type,
                operationResult: operation.result,
                operationAmount: "35000",
                operationCurrency: "EUR",
              },
            })
          ),
          Effect.result,
          Effect.provide(servicesFor(money))
        )
      );

    const read = async (booking: Booking) => {
      const [order] = await run(
        db
          .select({
            reservation: workspaceReservations.reservationState,
            payment: workspaceReservations.paymentState,
            code: workspaceReservations.failureCode,
          })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, booking.reservationId))
      );
      const [attempt] = await run(
        db
          .select({
            attempt: paymentAttempts.state,
            refund: paymentAttempts.refundState,
            refundedAmount: paymentAttempts.refundedAmountValue,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, booking.attemptId))
      );
      const recoveries = await run(
        db
          .select({ state: latePaymentRecoveries.state })
          .from(latePaymentRecoveries)
          .where(eq(latePaymentRecoveries.paymentAttemptId, booking.attemptId))
      );
      return {
        ...requireValue(order, "reservation"),
        ...requireValue(attempt, "attempt"),
        recoveries: recoveries.map(({ state }) => state),
      };
    };

    const endedState = expect.stringMatching(/^(failed|cancelled|expired)$/);
    const stillOpen = {
      reservation: "held",
      payment: "pending",
      attempt: "pending",
    } as const;
    const learnedOutcome = {
      paid: { reservation: "held", payment: "paid", attempt: "paid" },
      ended: {
        reservation: "held",
        payment: endedState,
        attempt: endedState,
      },
      "card ended": {
        reservation: "held",
        payment: "pending",
        attempt: endedState,
      },
      "waits for staff": stillOpen,
      "still open": stillOpen,
    } as const;

    describe.each(orders)("%s", (order) => {
      test.each(cells)(
        "a notification of a payment %s: %s",
        async (money, expected) => {
          const booking = await insertBooking(order);
          await notify(booking, money);
          expect(await read(booking)).toMatchObject(
            learnedOutcome[outcomeOn(order, expected)]
          );
        }
      );

      test.each(cells)(
        "the customer's return after a payment %s: %s",
        async (money, expected) => {
          const booking = await insertBooking(order);
          const outcome = outcomeOn(order, expected);
          const { status } = await returnFromCardPage(booking, money);
          expect(await read(booking)).toMatchObject(learnedOutcome[outcome]);
          if (outcome === "ended") {
            expect(status).toMatch(/^(payment_failed|cancelled)$/);
          }
          if (outcome === "card ended") expect(status).toBe("pending");
        }
      );

      test.each(cells)(
        "cleanup of a payment %s: %s",
        async (money, expected) => {
          const booking = await insertBooking(order);
          const cleaned = await cleanUp(booking, money);
          const after = await read(booking);
          if (
            expected === "ended" ||
            expected === "left by the customer" ||
            expected === "still open"
          ) {
            expect(cleaned).toBe("cancelled");
            expect(after).toMatchObject({
              reservation: "cancelled",
              attempt: endedState,
            });
          } else if (expected === "waits for staff") {
            expect(cleaned).toBe("skipped");
            expect(after).toMatchObject({
              ...learnedOutcome[expected],
              code: "payment_outcome_unconfirmed_before_cleanup",
            });
          } else {
            expect(cleaned).toBe("skipped");
            expect(after).toMatchObject(learnedOutcome.paid);
          }
        }
      );
    });

    test("frees the desk when the window ends after the customer left the card page", async () => {
      const booking = await insertBooking("card or QR");
      await notify(booking, "cancelled by the customer");
      expect(await read(booking)).toMatchObject({
        payment: "pending",
        attempt: "cancelled",
      });
      expect(await cleanUp(booking, "cancelled by the customer")).toBe(
        "cancelled"
      );
      expect(await read(booking)).toMatchObject({
        reservation: "cancelled",
        payment: "expired",
        attempt: "cancelled",
      });
    });

    test("tells a payment the customer left from one that was voided", async () => {
      const states = [];
      for (const money of ["cancelled by the customer", "voided"] as const) {
        const booking = await insertBooking("card only");
        await notify(booking, money);
        states.push((await read(booking)).attempt);
      }
      expect(states).toEqual(["cancelled", "failed"]);
    });

    const confirmBooking = async (order: Order) => {
      const booking = await insertBooking(order);
      await notify(booking, "captured");
      await run(
        db
          .update(workspaceReservations)
          .set({
            reservationState: "confirmed",
            fulfillmentState: "fulfilled",
            fulfilledAt: Temporal.Now.instant(),
          })
          .where(eq(workspaceReservations.id, booking.reservationId))
      );
      return booking;
    };

    const later: readonly (readonly [
      NexiMoneyAnswer,
      { readonly type: string; readonly result: string },
      { readonly refund: string; readonly refundedAmount: number | null },
    ])[] = [
      [
        "refunded",
        { type: "REFUND", result: "EXECUTED" },
        { refund: "refunded", refundedAmount: 35_000 },
      ],
      [
        "refunded before settlement",
        { type: "REFUND", result: "VOIDED" },
        { refund: "refunded", refundedAmount: 35_000 },
      ],
      [
        "partly refunded",
        { type: "REFUND", result: "EXECUTED" },
        { refund: "refunded", refundedAmount: 5_000 },
      ],
      [
        "refunded by an unknown amount",
        { type: "CAPTURE", result: "REFUNDED" },
        { refund: "not_required", refundedAmount: null },
      ],
      [
        "voided after capture",
        { type: "VOID", result: "VOIDED" },
        { refund: "not_required", refundedAmount: null },
      ],
    ];
    describe.each(orders)("%s, once confirmed", (order) => {
      test.each(later)(
        "keeps the booking when its payment is later %s",
        async (money, operation, refund) => {
          const booking = await confirmBooking(order);
          await notify(booking, money, operation);
          expect(await read(booking)).toMatchObject({
            reservation: "confirmed",
            payment: "paid",
            attempt: "paid",
            recoveries: [],
            ...refund,
          });
        }
      );
    });

    test("records a captured payment that was voided after the booking was confirmed", async () => {
      const booking = await confirmBooking("card only");
      const attempt = await run(
        PaymentAttemptRepository.pipe(
          Effect.flatMap((attempts) => attempts.findById(booking.attemptId)),
          Effect.provide(PaymentAttemptRepository.Default),
          Effect.provide(testDatabase.layer)
        )
      );
      if (!attempt || !isProviderPaymentAttempt(attempt))
        throw new Error("Expected a card payment.");
      const reconcile = (money: NexiMoneyAnswer) =>
        run(
          PaymentRefundService.pipe(
            Effect.flatMap((refunds) =>
              refunds.reconcileAttempt({
                attempt,
                correlationId: "synthetic-correlation",
              })
            ),
            Effect.provide(servicesFor(money))
          )
        );
      expect(await reconcile("captured")).toBe("no_refund");
      await reconcile("voided after capture");
      expect(await read(booking)).toMatchObject({
        reservation: "confirmed",
        attempt: "paid",
        refund: "refunded",
        refundedAmount: 35_000,
      });
    });
  }
);
