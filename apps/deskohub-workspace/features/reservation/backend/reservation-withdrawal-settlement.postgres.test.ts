import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { type DotyposReservationId, DotyposService } from "@deskohub/dotypos";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import {
  AlgoPinSchema,
  IgloohomeDeviceIdSchema,
  IgloohomePinIdSchema,
} from "@deskohub/igloohome";
import { testEmailAddress } from "@deskohub/test-email";
import { InvoiceCancellationService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import { reservationStatusCondition } from "@deskohub/workspace-backend/features/administration/reservation-status-condition";
import { FulfillmentLedger } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { ReservationCancellation } from "@deskohub/workspace-backend/features/reservation/backend/reservation-cancellation.service";
import { prepareReservationWithdrawal } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { ReservationWithdrawals } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawals";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.service";
import { WithdrawableContractFamilies } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawable-contract-families";
import { WithdrawalRepository } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import { WithdrawalEmails } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-emails.service";
import { WithdrawalRecording } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-recording";
import { and, eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import {
  paymentAttempts,
  reservationAccessGrants,
  workspaceReservations,
} from "@/db/schema";
import { CustomerAccountSections } from "@/features/account";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  type ReservationFixtureStage,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const database = await createWorkspacePostgresSuiteDatabase(
  "reservation_withdrawal_settlement"
);
afterAll(() => database?.close());

const paid = { value: 300_000, exponent: 2, currency: "CZK" } as const;

describe.skipIf(!database)("Settling a booking's withdrawal", () => {
  if (!database) return;
  const { db } = database;

  /** A paid booking with a live door code, and the steps that end it. */
  const book = async (
    fulfillment: NonNullable<ReservationFixtureStage["fulfillment"]>
  ) => {
    const bookedAt = Temporal.Now.instant()
      .subtract({ hours: 24 })
      .round("millisecond");
    const accountId = await Effect.runPromise(
      workspaceFixtures(db).customerAccount()
    );
    const id = workspaceReservationIdSchema.make(crypto.randomUUID());
    const reservation = await Effect.runPromise(
      workspaceFixtures(db).reservation({
        author: accountId,
        stage: { reservation: "confirmed", payment: "paid", fulfillment },
        at: bookedAt,
        overrides: { id },
      })
    );
    const { dotyposReservationId } = reservation;
    if (!dotyposReservationId) throw new Error("The booking has no hold.");
    const deliveryId =
      reservation.activeCustomerEmailDeliveryId ??
      EmailDeliveryIdSchema.make(crypto.randomUUID());
    const [attempt] = await Effect.runPromise(
      db
        .insert(paymentAttempts)
        .values({
          workspaceReservationId: id,
          provider: "nexi",
          providerOrderId: crypto.randomUUID(),
          state: "paid",
          amountValue: paid.value,
          amountExponent: paid.exponent,
          currency: paid.currency,
        })
        .returning({ id: paymentAttempts.id })
    );
    if (!attempt) throw new Error("The payment is missing.");
    await Effect.runPromise(
      db
        .update(workspaceReservations)
        .set({ activePaymentAttemptId: attempt.id })
        .where(eq(workspaceReservations.id, id))
    );
    await Effect.runPromise(
      db.insert(reservationAccessGrants).values({
        workspaceReservationId: id,
        deviceId: IgloohomeDeviceIdSchema.make("synthetic-keypad"),
        state: "issued",
        providerCredentialId: IgloohomePinIdSchema.make(crypto.randomUUID()),
        accessCode: AlgoPinSchema.make("1234567"),
        issuedAt: bookedAt,
        accessStartsAt: bookedAt.add({ hours: 48 }),
        accessEndsAt: bookedAt.add({ hours: 58 }),
      })
    );

    /** The bookings Dotypos cancelled. */
    const cancelledInDotypos: DotyposReservationId[] = [];
    /** What happens during each next Dotypos cancellation, before it is done. */
    const duringCancellation: Effect.Effect<unknown, Error>[] = [];
    const storage = Layer.mergeAll(
      WithdrawalRepository.Default,
      WorkspaceReservationRepository.Default,
      FulfillmentLedger.Default
    ).pipe(Layer.provideMerge(database.layer));
    const cancellation = ReservationCancellation.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(DotyposService, {
            getReservationWithoutCustomer: () =>
              Effect.succeed({
                status:
                  cancelledInDotypos.length > 0 ? "CANCELLED" : "CONFIRMED",
              }),
            cancelReservation: (cancelled) =>
              Effect.gen(function* () {
                yield* duringCancellation.shift() ?? Effect.void;
                cancelledInDotypos.push(cancelled);
              }),
          }),
          Layer.mock(WorkspaceReservationService, {
            getReservation: () =>
              Effect.succeed({
                id,
                dotyposReservationId,
                providerStatus:
                  cancelledInDotypos.length > 0 ? "CANCELLED" : "CONFIRMED",
              }),
          })
        )
      )
    );
    const families = Layer.effect(
      WithdrawableContractFamilies,
      Effect.map(ReservationWithdrawals, (family) => ({ get: () => family }))
    ).pipe(
      Layer.provide(ReservationWithdrawals.Default),
      Layer.provide(
        Layer.mergeAll(
          cancellation,
          Layer.mock(InvoiceCancellationService, {
            reconcileForWithdrawal: () => Effect.void,
          })
        )
      )
    );
    const layer = WithdrawalService.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          families,
          Layer.mock(WithdrawalRecording, {}),
          Layer.mock(CustomerAccountSections, {}),
          Layer.mock(WithdrawalEmails, {
            sendReceipt: () => Effect.void,
            sendOperatorNotice: () => Effect.void,
          })
        )
      ),
      Layer.provideMerge(storage)
    );
    const run = <A, E>(
      effect: Effect.Effect<A, E, Layer.Success<typeof layer>>
    ) => Effect.runPromise(effect.pipe(Effect.provide(layer)));

    const contract = { kind: "reservation", id } as const;
    return {
      dotyposReservationId,
      cancelledInDotypos,
      isWithdrawn: () =>
        run(
          Effect.flatMap(WorkspaceReservationRepository, (reservations) =>
            reservations.isWithdrawn(id)
          )
        ),
      /** Leaves the run sending the confirmation as a crash does. */
      crashSending: () =>
        run(
          db
            .update(workspaceReservations)
            .set({ updatedAt: Temporal.Now.instant().subtract({ minutes: 2 }) })
            .where(eq(workspaceReservations.id, id))
        ),
      /** What the queue and the daily sweep find to run again. */
      recoverSending: () =>
        run(
          Effect.gen(function* () {
            const ledger = yield* FulfillmentLedger;
            const now = Temporal.Now.instant();
            const stalled = yield* ledger.selectStalledPaidFulfillments({
              updatedBefore: now,
              limit: 1000,
            });
            return {
              swept: stalled.includes(id),
              claimed: yield* ledger.claimPaidFulfillment({
                id,
                staleProcessingBefore: now,
              }),
            };
          })
        ),
      duringCancellation,
      report: {
        delivered: (at = Temporal.Now.instant()) =>
          Effect.flatMap(FulfillmentLedger, (ledger) =>
            ledger.markCustomerEmailDeliveryFulfilled({
              customerEmailDeliveryId: deliveryId,
              fulfilledAt: at,
            })
          ).pipe(Effect.provide(storage)),
        bounced: (at = Temporal.Now.instant()) =>
          Effect.flatMap(FulfillmentLedger, (ledger) =>
            ledger.markCustomerEmailDeliveryFailed({
              customerEmailDeliveryId: deliveryId,
              failedAt: at,
            })
          ).pipe(Effect.provide(storage)),
      },
      /** Records the confirmation run's accepted send. */
      finishSending: () =>
        run(
          Effect.flatMap(FulfillmentLedger, (ledger) =>
            ledger.markAwaitingCustomerEmailDelivery({
              id,
              customerEmailDeliveryId: deliveryId,
              expectedActiveCustomerEmailDeliveryId: null,
            })
          )
        ),
      withdraw: () =>
        run(
          Effect.gen(function* () {
            const submittedAt = Temporal.Now.instant().round("millisecond");
            const { withdrawal } = yield* (yield* WithdrawalRepository).record({
              contract,
              accountId,
              locale: "en-US",
              contractLabel: "Synthetic booking",
              statementName: "Synthetic Customer",
              submittedAt,
              periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
              paidAmount: paid,
              refundAmount: paid,
              refundBasis: { kind: "full" },
              prepareContract: prepareReservationWithdrawal(id),
            });
            yield* (yield* WithdrawalService).settleRecorded({
              contract,
              receiptEmail: testEmailAddress("withdrawing-customer"),
              submittedAt: withdrawal.submittedAt,
            });
          })
        ),
      retry: () =>
        run(
          Effect.flatMap(WithdrawalService, (service) =>
            service.settleNow(contract)
          )
        ).then((settled) => Option.getOrThrow(settled).outcome),
      read: () =>
        run(
          Effect.gen(function* () {
            const matches = (status: "complete" | "needs_attention") =>
              db
                .select({ id: workspaceReservations.id })
                .from(workspaceReservations)
                .where(
                  and(
                    eq(workspaceReservations.id, id),
                    reservationStatusCondition(status)
                  )
                )
                .pipe(Effect.map((rows) => rows.length === 1));
            const [row] = yield* db
              .select({
                reservation: workspaceReservations.reservationState,
                cause: workspaceReservations.cancellationCause,
                door: reservationAccessGrants.state,
                refund: paymentAttempts.refundState,
                refundTarget: paymentAttempts.refundTargetValue,
              })
              .from(workspaceReservations)
              .innerJoin(
                reservationAccessGrants,
                eq(reservationAccessGrants.workspaceReservationId, id)
              )
              .innerJoin(
                paymentAttempts,
                eq(paymentAttempts.workspaceReservationId, id)
              )
              .where(eq(workspaceReservations.id, id));
            const withdrawal = Option.getOrThrow(
              yield* (yield* WithdrawalRepository).findByContract(contract)
            );
            return {
              ...row,
              settled: withdrawal.settledAt !== null,
              failure: withdrawal.stepRetries.contract_cancellation.failureCode,
              complete: yield* matches("complete"),
              needsAttention: yield* matches("needs_attention"),
            };
          })
        ),
    };
  };

  /** Ended, with the full refund owed, which staff see. */
  const ended = {
    reservation: "cancelled",
    cause: "customer_withdrawal",
    door: "expired",
    refund: "required",
    refundTarget: paid.value,
    settled: true,
    failure: null,
    complete: false,
    needsAttention: true,
  };

  test("ends a booking whose confirmation was never reported, once", async () => {
    const booking = await book("awaiting_delivery");
    await booking.withdraw();
    expect(await booking.read()).toEqual(ended);
    expect(await booking.retry()).toBe("already_settled");
    expect(await booking.read()).toEqual(ended);
    expect(booking.cancelledInDotypos).toEqual([booking.dotyposReservationId]);
  });

  test.each(["delivered", "bounced"] as const)(
    "ends it when the confirmation is reported %s meanwhile",
    async (outcome) => {
      const booking = await book("awaiting_delivery");
      booking.duringCancellation.push(
        Effect.suspend(() => booking.report[outcome]())
      );
      await booking.withdraw();
      expect(await booking.read()).toEqual(ended);
    }
  );

  test.each(["delivered", "bounced"] as const)(
    "stays ended when the confirmation is reported %s afterwards",
    async (outcome) => {
      const booking = await book("awaiting_delivery");
      await booking.withdraw();
      await Effect.runPromise(booking.report[outcome]());
      expect(await booking.read()).toEqual(ended);
    }
  );

  test("shows staff a cancellation Dotypos refuses, never a finished booking, until a retry ends it", async () => {
    const booking = await book("awaiting_delivery");
    // Settlement tries a step three times before it waits for the next run.
    booking.duringCancellation.push(
      ...Array.from({ length: 3 }, () =>
        Effect.fail(new Error("Synthetic Dotypos failure"))
      )
    );
    await booking.withdraw();
    await Effect.runPromise(booking.report.delivered());
    expect(await booking.read()).toMatchObject({
      reservation: "cancellation_failed",
      door: "expired",
      settled: false,
      failure: "reservation_dotypos_failed",
      complete: false,
      needsAttention: true,
    });
    expect(await booking.retry()).toBe("settled");
    expect(await booking.read()).toEqual(ended);
  });

  test("waits for a confirmation still being sent, then ends without its report", async () => {
    const booking = await book("processing");
    await booking.withdraw();
    expect(await booking.read()).toMatchObject({
      reservation: "confirmed",
      settled: false,
      failure: "reservation_confirmation_in_progress",
      needsAttention: true,
    });
    expect(booking.cancelledInDotypos).toEqual([]);
    expect(await booking.isWithdrawn()).toBe(true);
    await booking.finishSending();
    expect(await booking.retry()).toBe("settled");
    expect(await booking.read()).toEqual(ended);
  });

  test("ends a booking whose confirmation run crashed, and never lets it be recovered", async () => {
    const booking = await book("processing");
    const other = await book("processing");
    await booking.crashSending();
    await other.crashSending();
    expect(await booking.isWithdrawn()).toBe(false);

    // Dotypos fails first, so the booking stays unfinished for a while.
    booking.duringCancellation.push(
      Effect.fail(new Error("Synthetic Dotypos failure"))
    );
    await booking.withdraw();

    expect(await booking.isWithdrawn()).toBe(true);
    expect(await other.isWithdrawn()).toBe(false);
    expect(await booking.recoverSending()).toEqual({
      swept: false,
      claimed: null,
    });
    expect(await other.recoverSending()).toMatchObject({
      swept: true,
      claimed: { fulfillmentState: "processing" },
    });
    // The failure touched the booking. The next retry comes minutes later.
    await booking.crashSending();
    expect(await booking.retry()).toBe("settled");
    expect(await booking.read()).toEqual(ended);
  });

  test("finishes on a retry once the run that was sending has gone quiet", async () => {
    const booking = await book("processing");
    await booking.withdraw();
    expect(await booking.read()).toMatchObject({ reservation: "confirmed" });
    await booking.crashSending();
    expect(await booking.recoverSending()).toEqual({
      swept: false,
      claimed: null,
    });
    expect(await booking.retry()).toBe("settled");
    expect(await booking.read()).toEqual(ended);
  });
});
