import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { DotyposService, DotyposUnavailable } from "@deskohub/dotypos";
import { NexiOrderIdSchema, NexiService } from "@deskohub/nexi";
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
import { AccountingSnapshotKeyService } from "@/features/accounting/backend/accounting-snapshot-key.service";
import { testAccountingStorage } from "@/features/accounting/backend/accounting-storage.test-utils";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { WorkspaceAvailabilityService } from "@/features/reservation/backend/workspace-availability.service";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { LatePaymentRecoveryService } from "../payment/late-payment-recovery.service";
import { LatePaymentRecoveryQueueService } from "../payment/late-payment-recovery-queue.service";
import {
  type NexiVerification,
  nexiVerificationFixture,
} from "../payment/nexi-verification.test-utils";
import { withReservationPaymentHandlers } from "../payment/order-payment-handlers.test-utils";
import { PaymentProvidersFromNexi } from "../payment/payment-providers";
import { ProviderPaymentFinalizationService } from "../payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { WorkspaceTableAssignmentService } from "../reservation/workspace-table-assignment.service";
import { ReservationHoldCleanupService } from "./reservation-hold-cleanup.service";
import { UnpaidHoldRelease } from "./unpaid-hold-release.service";

const testDatabase = await connectWorkspacePostgresTestDatabase();

/** The bank started checking the card and never answered. */
const bankStepOpen = nexiVerificationFixture("pending", {
  operationCount: 1,
  authorizedAmount: "0",
  capturedAmount: "0",
  orderStatus: "AUTHORIZATION",
});

describe.skipIf(!testDatabase)(
  "a booking whose customer left during the bank step, on disposable Postgres",
  () => {
    if (!testDatabase) return;
    const { db } = testDatabase;
    const run = <A>(query: Effect.Effect<A, unknown>) =>
      Effect.runPromise(query);

    const insertBooking = async (payment: "own hold" | "shared window") => {
      const startedAt = Temporal.Now.instant().round("millisecond");
      const holdExpiresAt = startedAt.add({ minutes: 30 });
      const reservation = await run(
        workspaceFixtures(db).reservation({
          stage: { reservation: "held", payment: "pending" },
          overrides: { reservationHoldExpiresAt: holdExpiresAt },
        })
      );
      const orderId = standaloneReservationOrderId(reservation.id);
      const attemptId = paymentAttemptIdSchema.make(
        `bank-step-${crypto.randomUUID()}`
      );
      await run(
        db.insert(paymentAttempts).values({
          id: attemptId,
          orderId,
          workspaceReservationId: reservation.id,
          provider: "nexi",
          providerOrderId: NexiOrderIdSchema.make(`order-${attemptId}`),
          securityToken: "synthetic-token",
          providerOrderCreatedAt: startedAt,
          state: "pending",
          amountValue: 35_000,
          amountExponent: 2,
          currency: "CZK",
        })
      );
      await run(
        db
          .update(workspaceReservations)
          .set({ activePaymentAttemptId: attemptId })
          .where(eq(workspaceReservations.id, reservation.id))
      );
      if (payment === "shared window") {
        await run(
          db.insert(reservationPaymentWindows).values({
            orderId,
            expiresAt: holdExpiresAt,
            accountKey: "synthetic-account",
            cardAttemptId: attemptId,
          })
        );
      }
      return {
        reservationId: reservation.id,
        orderId,
        attemptId,
        holdExpiresAt,
        hoursLater: (hours: number) =>
          startedAt.add({ minutes: Math.round(hours * 60) }),
      };
    };
    type Booking = Awaited<ReturnType<typeof insertBooking>>;

    const cancelReservation = mock(
      (): Effect.Effect<void, DotyposUnavailable> => Effect.void
    );
    const createReservation = mock(() => Effect.die("must not book again"));

    const repositories = Layer.mergeAll(
      WorkspaceReservationRepository.Default,
      LatePaymentRecoveryRepository.Default,
      PaymentAttemptRepository.Default,
      QrPaymentRepository.Default,
      PaymentLifecycleRepository.Default.pipe(
        Layer.provide(
          testAccountingStorage(
            testDatabase.layer,
            AccountingSnapshotKeyService.Default
          )
        )
      )
    ).pipe(Layer.provideMerge(testDatabase.layer));

    const servicesFor = (verification: NexiVerification) => {
      const collaborators = Layer.mergeAll(
        repositories,
        recordCheckoutAnalytics().layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(testDatabase.databasePool),
        Layer.mock(DotyposService, {
          getReservationStatus: () => Effect.succeed("NEW" as const),
          cancelReservation,
          createReservation,
        }),
        Layer.mock(LatePaymentRecoveryQueueService, {
          enqueue: () => Effect.void,
        }),
        Layer.mock(AccountingDocumentSnapshots, {
          find: () => Effect.die("must not rebuild the booking"),
        }),
        Layer.mock(WorkspaceAvailabilityService, {}),
        Layer.mock(WorkspaceTableAssignmentService, {}),
        Layer.mock(ReservationFulfillment, {
          run: () => Effect.die("must not confirm the booking"),
        }),
        PaymentProvidersFromNexi.pipe(
          Layer.provide(
            Layer.mock(NexiService, {
              verifyPaymentOutcome: () => Effect.succeed(verification),
            })
          )
        )
      );
      return Layer.mergeAll(
        ReservationHoldCleanupService.Default,
        LatePaymentRecoveryService.Default
      ).pipe(
        Layer.provide(UnpaidHoldRelease.Default),
        Layer.provide(
          ProviderPaymentFinalizationService.Default.pipe(
            Layer.provide(collaborators.pipe(withReservationPaymentHandlers))
          )
        ),
        Layer.provide(collaborators)
      );
    };

    const cleanUp = (
      booking: Booking,
      hoursLater: number,
      verification = bankStepOpen
    ) =>
      run(
        ReservationHoldCleanupService.pipe(
          Effect.flatMap((cleanup) =>
            cleanup.cancelOrderHold({
              orderId: booking.reservationId,
              holdExpiresAt: booking.holdExpiresAt,
              checkedAt: booking.hoursLater(hoursLater),
            })
          ),
          Effect.provide(servicesFor(verification))
        )
      );

    /** The bank confirms after the release, and Nexi tells Workspace. */
    const confirmLate = (
      booking: Booking,
      payment: "own hold" | "shared window"
    ) =>
      run(
        Effect.gen(function* () {
          const paidAt = booking.hoursLater(30);
          if (payment === "shared window") {
            const lifecycle = yield* PaymentLifecycleRepository;
            const { settlement } = yield* lifecycle.markPaid({
              id: booking.attemptId,
              orderId: booking.orderId,
              providerOperationId: "synthetic-late-operation",
              paidAt,
            });
            return settlement;
          }
          const recoveries = yield* LatePaymentRecoveryRepository;
          yield* recoveries.start({
            paymentAttemptId: booking.attemptId,
            workspaceReservationId: booking.reservationId,
            verifiedPaidAt: paidAt,
          });
          const recovery = yield* LatePaymentRecoveryService;
          return yield* recovery.recover({
            paymentAttemptId: booking.attemptId,
          });
        }).pipe(
          Effect.provide(Layer.merge(servicesFor(bankStepOpen), repositories))
        )
      );

    const read = async (booking: Booking) => {
      const [reservation] = await run(
        db
          .select()
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, booking.reservationId))
      );
      const [attempt] = await run(
        db
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, booking.attemptId))
      );
      return {
        reservation: requireValue(reservation, "reservation"),
        attempt: requireValue(attempt, "payment attempt"),
      };
    };

    describe.each(["own hold", "shared window"] as const)("%s", (payment) => {
      test("keeps the booking for the first 24 hours", async () => {
        const booking = await insertBooking(payment);
        cancelReservation.mockClear();

        expect(await cleanUp(booking, 23.9)).toBe("skipped");

        expect(cancelReservation).not.toHaveBeenCalled();
        expect(await read(booking)).toMatchObject({
          reservation: { reservationState: "held", paymentState: "pending" },
          attempt: { state: "pending" },
        });
      });

      test("releases the booking after 24 hours", async () => {
        const booking = await insertBooking(payment);
        cancelReservation.mockClear();

        expect(await cleanUp(booking, 24)).toBe("cancelled");

        expect(cancelReservation).toHaveBeenCalledTimes(1);
        expect(await read(booking)).toMatchObject({
          reservation: {
            reservationState: "cancelled",
            paymentState: "expired",
            cancellationCause: "hold_expired",
          },
          attempt: {
            state: "expired",
            failureCode: "payment_unfinished_at_bank_step",
          },
        });
      });

      test("keeps a booking whose payment holds money", async () => {
        const booking = await insertBooking(payment);
        cancelReservation.mockClear();

        expect(
          await cleanUp(
            booking,
            48,
            nexiVerificationFixture("pending", { authorizedAmount: "35000" })
          )
        ).toBe("skipped");

        expect(cancelReservation).not.toHaveBeenCalled();
        expect((await read(booking)).reservation.reservationState).toBe("held");
      });

      test("refunds a payment the bank confirms after the release", async () => {
        const booking = await insertBooking(payment);
        await cleanUp(booking, 24);

        expect(await confirmLate(booking, payment)).toBe("refund_required");

        expect(createReservation).not.toHaveBeenCalled();
        expect(await read(booking)).toMatchObject({
          reservation: { reservationState: "cancelled" },
          attempt: { state: "paid", refundState: "required" },
        });
      });

      test("still refunds when Dotypos could not release the booking", async () => {
        const booking = await insertBooking(payment);
        cancelReservation.mockImplementationOnce(() =>
          Effect.fail(
            new DotyposUnavailable({
              operation: "cancelReservation",
              reason: "timeout",
            })
          )
        );
        await expect(cleanUp(booking, 24)).rejects.toThrow();
        expect((await read(booking)).reservation.reservationState).toBe(
          "cancellation_failed"
        );
        cancelReservation.mockClear();

        expect(await confirmLate(booking, payment)).toBe("refund_required");

        expect((await read(booking)).attempt).toMatchObject({
          state: "paid",
          refundState: "required",
        });
        if (payment === "own hold") {
          // A paid booking is never cleaned up again, so recovery frees the seat.
          expect(cancelReservation).toHaveBeenCalledTimes(1);
          expect((await read(booking)).reservation.reservationState).toBe(
            "cancelled"
          );
          const [recovery] = await run(
            db
              .select()
              .from(latePaymentRecoveries)
              .where(
                eq(latePaymentRecoveries.paymentAttemptId, booking.attemptId)
              )
          );
          expect(recovery?.failureCode).toBe(
            "late_payment_after_unfinished_bank_step"
          );
        }
      });
    });
  }
);
