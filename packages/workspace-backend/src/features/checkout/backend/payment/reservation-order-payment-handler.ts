import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  reservationIdForOrder,
  type WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";

import { Effect } from "effect";
import {
  reservationLogFields,
  WorkspaceReservationRepository,
} from "../../../reservation/backend/workspace-reservation.repository";
import { PaidFulfillmentQueueService } from "../fulfillment/paid-fulfillment-queue.service";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { LatePaymentRecoveryQueueService } from "./late-payment-recovery-queue.service";
import type { AdmittingOrderPaymentHandler } from "./order-payment-handler";

type ReservationPaymentAdmissionDetails = Pick<
  Parameters<
    PaymentLifecycleRepository["Service"]["completeInternalPayment"]
  >[0],
  "commitment" | "accountingSnapshot"
>;

// A pending recovery that hasn't progressed may have lost its queue message.
const stalledRecoveryEnqueueAfter = { minutes: 1 } as const;

export const makeReservationOrderPaymentHandler = Effect.fnUntraced(
  function* (input: {
    readonly fulfill: (
      orderId: WorkspaceReservationId
    ) => Effect.Effect<void, Error>;
    readonly enqueueRecovery: (input: {
      readonly paymentAttemptId: PaymentAttemptId;
    }) => Effect.Effect<void, Error>;
  }) {
    const { fulfill, enqueueRecovery } = input;
    const reservations = yield* WorkspaceReservationRepository;
    const lifecycle = yield* PaymentLifecycleRepository;
    const paidQueue = yield* PaidFulfillmentQueueService;
    const recoveries = yield* LatePaymentRecoveryRepository;

    const handler: AdmittingOrderPaymentHandler<ReservationPaymentAdmissionDetails> =
      {
        load: (orderId) =>
          reservations.findById(reservationIdForOrder(orderId)).pipe(
            Effect.map(
              (reservation) =>
                reservation && {
                  id: orderId,
                  correlationId: reservation.correlationId,
                  activePaymentAttemptId: reservation.activePaymentAttemptId,
                  paymentState: reservation.paymentState,
                  fulfillmentState: reservation.fulfillmentState,
                  logFields: reservationLogFields(reservation),
                }
            )
          ),
        admitProvider: ({
          details: { commitment, accountingSnapshot },
          ...input
        }) =>
          lifecycle.createPendingProviderAttempt({
            ...input,
            commitment,
            accountingSnapshot,
          }),
        admitInternal: ({
          details: { commitment, accountingSnapshot },
          ...input
        }) =>
          lifecycle.completeInternalPayment({
            ...input,
            commitment,
            accountingSnapshot,
          }),
        attachProviderSession: lifecycle.attachProviderSession,
        markPaid: lifecycle.markPaid,
        markTerminal: lifecycle.markTerminal,
        fulfill: (orderId) => fulfill(reservationIdForOrder(orderId)),
        scheduleFulfillment: Effect.fn(
          "providerPaymentFinalization.enqueueFulfillment"
        )(function* (input) {
          const reservationId = reservationIdForOrder(input.orderId);
          yield* paidQueue.enqueue({ orderId: reservationId }).pipe(
            Effect.tap(() =>
              Effect.logInfo("Payment finalization fulfillment enqueued")
            ),
            Effect.catch((cause) =>
              Effect.logError(
                "Paid order fulfillment could not be enqueued; fulfilling inline",
                { ...input, cause }
              ).pipe(
                Effect.andThen(fulfill(reservationId)),
                Effect.tapError((cause) =>
                  Effect.logFatal(
                    "Paid order fulfillment failed during finalization",
                    {
                      ...input,
                      cause,
                    }
                  )
                ),
                Effect.ignore
              )
            )
          );
        }),
        resumeRecovery: Effect.fnUntraced(function* ({
          paymentAttemptId,
          requeue,
        }) {
          const existing =
            yield* recoveries.findByPaymentAttemptId(paymentAttemptId);
          if (!existing) return false;
          if (
            existing.state === "pending" &&
            (requeue ||
              Temporal.Instant.compare(
                existing.createdAt,
                Temporal.Now.instant().subtract(stalledRecoveryEnqueueAfter)
              ) < 0)
          ) {
            yield* enqueueRecovery({ paymentAttemptId });
          }
          return true;
        }),
        startRecovery: ({ orderId, paymentAttemptId, ...facts }) =>
          recoveries
            .start({
              paymentAttemptId,
              workspaceReservationId: reservationIdForOrder(orderId),
              ...facts,
            })
            .pipe(Effect.andThen(() => enqueueRecovery({ paymentAttemptId }))),
      };
    return handler;
  }
);

/** The reservation handler, fulfilling through the running services. */
export const reservationOrderPaymentHandler = Effect.gen(function* () {
  const fulfillment = yield* ReservationFulfillment;
  const recoveryQueue = yield* LatePaymentRecoveryQueueService;
  return yield* makeReservationOrderPaymentHandler({
    fulfill: fulfillment.run,
    enqueueRecovery: recoveryQueue.enqueue,
  });
});
