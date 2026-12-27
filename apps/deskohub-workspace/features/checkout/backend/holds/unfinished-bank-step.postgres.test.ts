import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { DotyposService, DotyposUnavailable } from "@deskohub/dotypos";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import {
  getLatePaymentStatusKind,
  toCheckoutStatusKind,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-reservation-status-kind";
import { latePaymentMoneyAnswering } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-money.test-utils";
import {
  type NexiOrderAnswer,
  nexiAnswering,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/nexi-order-answers.test-utils";
import { unpaidOutcomeColumns } from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import { holdOutcomeColumns } from "@deskohub/workspace-backend/features/reservation/backend/hold-outcome";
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
import { unusedTeamTableHolds } from "@/features/team-table/backend/team-table-services.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { LatePaymentRecoveryService } from "../payment/late-payment-recovery.service";
import { LatePaymentRecoveryQueueService } from "../payment/late-payment-recovery-queue.service";
import { withReservationPaymentHandlers } from "../payment/order-payment-handlers.test-utils";
import { PaymentProvidersFromNexi } from "../payment/payment-providers";
import { ProviderPaymentFinalizationService } from "../payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { WorkspaceTableAssignmentService } from "../reservation/workspace-table-assignment.service";
import { holdReleaseDotypos } from "./hold-release-dotypos.test-utils";
import { ReservationHoldCleanupService } from "./reservation-hold-cleanup.service";
import { UnpaidHoldRelease } from "./unpaid-hold-release.service";

const testDatabase = await connectWorkspacePostgresTestDatabase();

const authorization = (operationResult?: string): NexiOrderAnswer => ({
  operations: [
    {
      operationType: "AUTHORIZATION",
      ...(operationResult && { operationResult }),
    },
  ],
});

/** The bank started checking the card and never answered. */
const bankStepOpen = authorization("THREEDS_VALIDATED");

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
      const qrAttemptId = paymentAttemptIdSchema.make(`qr-${attemptId}`);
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
          db.insert(paymentAttempts).values({
            id: qrAttemptId,
            orderId,
            workspaceReservationId: reservation.id,
            provider: "fio",
            providerOrderId: `reference-${qrAttemptId}`,
            state: "pending",
            amountValue: 35_000,
            amountExponent: 2,
            currency: "CZK",
          })
        );
        await run(
          db.insert(reservationPaymentWindows).values({
            orderId,
            expiresAt: holdExpiresAt,
            accountKey: "synthetic-account",
            cardAttemptId: attemptId,
            qrAttemptId,
          })
        );
      }
      return {
        reservationId: reservation.id,
        orderId,
        attemptId,
        qrAttemptId,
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

    // Other suites share the table the nightly sweep reads.
    const sweepingOnly = (reservationId: Booking["reservationId"]) =>
      Layer.effect(
        WorkspaceReservationRepository,
        Effect.map(WorkspaceReservationRepository, (repository) => {
          const own =
            (select: typeof repository.selectExpiredHolds) =>
            ({ now }: Parameters<typeof select>[0]) =>
              select({ now, limit: 10_000 }).pipe(
                Effect.map((rows) =>
                  rows.filter(({ id }) => id === reservationId)
                )
              );
          return {
            ...repository,
            selectExpiredHolds: own(repository.selectExpiredHolds),
            selectOverdueHoldCreations: own(
              repository.selectOverdueHoldCreations
            ),
            selectFailedHoldReleases: own(repository.selectFailedHoldReleases),
          };
        })
      ).pipe(Layer.provide(repositories));

    const servicesFor = (
      answer: NexiOrderAnswer,
      reservationId?: Booking["reservationId"]
    ) => {
      const collaborators = Layer.mergeAll(
        repositories,
        reservationId ? sweepingOnly(reservationId) : Layer.empty,
        recordCheckoutAnalytics().layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(testDatabase.databasePool),
        Layer.mock(DotyposService, {
          ...holdReleaseDotypos({
            getReservationStatus: () => Effect.succeed("NEW" as const),
            cancelReservation,
          }),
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
          Layer.provide(nexiAnswering(() => answer))
        )
      );
      return Layer.mergeAll(
        ReservationHoldCleanupService.Default,
        LatePaymentRecoveryService.Default.pipe(
          Layer.provide(unusedTeamTableHolds)
        )
      ).pipe(
        Layer.provide(UnpaidHoldRelease.Default),
        Layer.provide(
          ProviderPaymentFinalizationService.Default.pipe(
            Layer.provide(collaborators.pipe(withReservationPaymentHandlers))
          )
        ),
        Layer.provide(latePaymentMoneyAnswering()),
        Layer.provide(collaborators)
      );
    };

    const cleanUp = (
      booking: Booking,
      hoursLater: number,
      answer = bankStepOpen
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
          Effect.provide(servicesFor(answer))
        )
      );

    /** The nightly sweep, that many hours after the hold's deadline. */
    const sweep = (booking: Booking, hoursLater: number) =>
      run(
        ReservationHoldCleanupService.pipe(
          Effect.flatMap((cleanup) =>
            cleanup.sweepExpiredHolds({
              now: booking.holdExpiresAt.add({ hours: hoursLater }),
              limit: 25,
            })
          ),
          Effect.provide(servicesFor(bankStepOpen, booking.reservationId))
        )
      );

    /** The money arrives after the release, by card or by QR transfer. */
    const confirmLate = (
      booking: Booking,
      payment: "own hold" | "shared window" | "QR transfer"
    ) =>
      run(
        Effect.gen(function* () {
          const paidAt = booking.hoursLater(30);
          const lifecycle = yield* PaymentLifecycleRepository;
          const recoveries = yield* LatePaymentRecoveryRepository;
          const paymentAttemptId =
            payment === "QR transfer" ? booking.qrAttemptId : booking.attemptId;
          const receipt = {
            id: paymentAttemptId,
            orderId: booking.orderId,
            providerOperationId: `late-${paymentAttemptId}`,
            paidAt,
          };
          if (payment === "shared window") {
            const { settlement } = yield* lifecycle.markPaid(receipt);
            expect(settlement).toBe("recovery_pending");
          } else if (payment === "QR transfer") {
            expect(yield* lifecycle.recordVerifiedQrPayment(receipt)).toEqual({
              status: "recover",
            });
          } else {
            yield* recoveries.start({
              paymentAttemptId,
              workspaceReservationId: booking.reservationId,
              verifiedPaidAt: paidAt,
            });
          }
          const recovery = yield* LatePaymentRecoveryService;
          return yield* recovery.recover({ paymentAttemptId });
        }).pipe(
          Effect.provide(Layer.merge(servicesFor(bankStepOpen), repositories))
        )
      );

    const read = async (booking: Booking, attemptId = booking.attemptId) => {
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
          .where(eq(paymentAttempts.id, attemptId))
      );
      const [recovery] = await run(
        db
          .select()
          .from(latePaymentRecoveries)
          .where(eq(latePaymentRecoveries.paymentAttemptId, attemptId))
      );
      const booked = requireValue(reservation, "reservation");
      return {
        reservation: booked,
        attempt: requireValue(attempt, "payment attempt"),
        recovery,
        customerStatus:
          getLatePaymentStatusKind(booked, recovery ?? null) ??
          toCheckoutStatusKind(booked, Temporal.Now.instant()),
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

      test("fails the cleanup while Nexi doesn't answer, so its queue asks again", async () => {
        const booking = await insertBooking(payment);
        cancelReservation.mockClear();

        await expect(
          cleanUp(booking, 24, { operations: [], unavailable: true })
        ).rejects.toThrow();
        expect(cancelReservation).not.toHaveBeenCalled();
        expect(await read(booking)).toMatchObject({
          reservation: {
            reservationState: "held",
            paymentState: "pending",
            ...holdOutcomeColumns("payment_unconfirmed"),
          },
          attempt: { state: "pending" },
        });

        expect(await cleanUp(booking, 24.1)).toBe("cancelled");
        expect(cancelReservation).toHaveBeenCalledTimes(1);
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
            ...unpaidOutcomeColumns("bank_step_unfinished"),
          },
        });
      });

      test.each<[string, NexiOrderAnswer]>([
        ["an authorization without order totals", authorization("AUTHORIZED")],
        [
          "an authorization with zero order totals",
          {
            ...authorization("AUTHORIZED"),
            totals: { authorizedAmount: "0", capturedAmount: "0" },
          },
        ],
        [
          "an authorized order total",
          { ...bankStepOpen, totals: { authorizedAmount: "35000" } },
        ],
        [
          "a declined try next to an authorized one",
          {
            operations: [
              { operationType: "AUTHORIZATION", operationResult: "DECLINED" },
              { operationType: "AUTHORIZATION", operationResult: "AUTHORIZED" },
            ],
          },
        ],
        ["an unknown result", authorization("SOMETHING_NEW")],
        ["no result", authorization()],
        [
          "an unfinished void",
          {
            operations: [{ operationType: "VOID", operationResult: "PENDING" }],
          },
        ],
        [
          "an authorization next to an unfinished capture",
          {
            operations: [
              { operationType: "AUTHORIZATION", operationResult: "AUTHORIZED" },
              { operationType: "CAPTURE", operationResult: "PENDING" },
            ],
          },
        ],
      ])(
        "keeps the booking for staff when Nexi reports %s",
        async (_name, answer) => {
          const booking = await insertBooking(payment);
          cancelReservation.mockClear();

          expect(await cleanUp(booking, 48, answer)).toBe("skipped");

          expect(cancelReservation).not.toHaveBeenCalled();
          const { reservation, attempt } = await read(booking);
          expect(attempt.state).toBe("pending");
          // This outcome shows staff that the payment needs review.
          expect(reservation).toMatchObject({
            reservationState: "held",
            ...holdOutcomeColumns("payment_unconfirmed"),
          });
        }
      );

      test("refunds a payment the bank confirms after the release", async () => {
        const booking = await insertBooking(payment);
        await cleanUp(booking, 24);

        expect(await confirmLate(booking, payment)).toBe("refund_required");

        expect(createReservation).not.toHaveBeenCalled();
        expect(await read(booking)).toMatchObject({
          reservation: { reservationState: "cancelled" },
          attempt: { state: "paid", refundState: "required" },
          recovery: { failureCode: "late_payment_after_unfinished_bank_step" },
          customerStatus: "late_payment_refund",
        });
      });

      test("the nightly sweep releases it a day after Dotypos had refused", async () => {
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
        cancelReservation.mockClear();

        expect(await sweep(booking, 25)).toEqual({
          cancelled: 1,
          skipped: 0,
          failed: 0,
        });

        expect(cancelReservation).toHaveBeenCalledTimes(1);
        expect(await read(booking)).toMatchObject({
          reservation: {
            reservationState: "cancelled",
            paymentState: "expired",
          },
          attempt: { state: "expired" },
        });
      });

      test("frees the spot before the refund when Dotypos had refused the release", async () => {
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

        // A paid booking is never cleaned up again, so recovery frees the seat.
        expect(cancelReservation).toHaveBeenCalledTimes(1);
        expect(await read(booking)).toMatchObject({
          reservation: { reservationState: "cancelled" },
          attempt: { state: "paid", refundState: "required" },
          customerStatus: "late_payment_refund",
        });
      });
    });

    test("refunds a QR transfer that arrives after the release", async () => {
      const booking = await insertBooking("shared window");
      await cleanUp(booking, 24);

      expect(await confirmLate(booking, "QR transfer")).toBe("refund_required");

      expect(await read(booking, booking.qrAttemptId)).toMatchObject({
        reservation: { reservationState: "cancelled" },
        attempt: { state: "paid", refundState: "required" },
        customerStatus: "late_payment_refund",
      });
    });
  }
);
