import { Effect } from "effect";
import { ReservationFulfillment } from "../fulfillment/reservation-fulfillment.service";
import { LatePaymentRecoveryQueueService } from "./late-payment-recovery-queue.service";
import { makeReservationOrderPaymentHandler } from "./reservation-order-payment-handler";

/**
 * The reservation handler, fulfilling through the running services. Kept out
 * of `reservation-order-payment-handler` so the Workspace API's payment
 * runtime doesn't load the fulfillment, email and PDF stack.
 */
export const reservationOrderPaymentHandler = Effect.gen(function* () {
  const fulfillment = yield* ReservationFulfillment;
  const recoveryQueue = yield* LatePaymentRecoveryQueueService;
  return yield* makeReservationOrderPaymentHandler({
    fulfill: fulfillment.run,
    enqueueRecovery: recoveryQueue.enqueue,
  });
});
