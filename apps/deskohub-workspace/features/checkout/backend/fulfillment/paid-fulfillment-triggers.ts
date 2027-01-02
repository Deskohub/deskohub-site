import {
  leaveWithdrawalToSchedule,
  matchPaidFulfillmentMessage,
} from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { Effect, Layer } from "effect";
import { FulfillmentLedger } from "./fulfillment-ledger.repository";
import { processPaidFulfillmentMessage } from "./paid-fulfillment-queue-consumer";
import { ReservationFulfillment } from "./reservation-fulfillment.service";

// The trigger adapters read fulfillment progress from the ledger, so their
// routes get both here instead of reaching into the module.
const TriggerLive = Layer.mergeAll(
  ReservationFulfillment.Live,
  FulfillmentLedger.Live
);

/** The paid-fulfillment queue route's message handler. */
export const consumePaidFulfillmentMessage = matchPaidFulfillmentMessage({
  PaidOrder: (message) =>
    processPaidFulfillmentMessage(message).pipe(Effect.provide(TriggerLive)),
  // Only the backend queues withdrawals, and its own worker settles them.
  RecordedWithdrawal: leaveWithdrawalToSchedule,
});
