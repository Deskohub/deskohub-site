import { makeReservationOrderPaymentHandler as makeHandler } from "@deskohub/workspace-backend/features/checkout/backend/payment/reservation-order-payment-handler";
import { Effect } from "effect";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { LatePaymentRecoveryQueueService } from "./late-payment-recovery-queue.service";

export const makeReservationOrderPaymentHandler = Effect.gen(function* () {
  const fulfillment = yield* ReservationFulfillment;
  const recoveryQueue = yield* LatePaymentRecoveryQueueService;
  return yield* makeHandler({
    fulfill: fulfillment.run,
    enqueueRecovery: recoveryQueue.enqueue,
  });
});
