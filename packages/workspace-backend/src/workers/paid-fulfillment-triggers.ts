import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, type Layer, Option } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import type { FulfillmentLedger } from "../features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import {
  PaidFulfillmentPendingError,
  processPaidFulfillmentMessage,
} from "../features/checkout/backend/fulfillment/paid-fulfillment-queue-consumer";
import { reconcileStalledPaidFulfillments } from "../features/checkout/backend/fulfillment/paid-fulfillment-reconciliation";
import type { ReservationFulfillment } from "../features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { findPassPurchaseOrderId } from "../features/order/backend/order-kind";
import { deliverPassPurchaseInWorker } from "./pass-purchase-order-payment-handler";
import { WorkerReservationFulfillmentLive } from "./reservation-fulfillment-live";

/** What the paid-fulfillment triggers run over; routes inject it in tests. */
export type PaidFulfillmentTriggerLayer = Layer.Layer<
  ReservationFulfillment | FulfillmentLedger,
  unknown
>;

/** The workers' fulfillment and ledger, built per run. */
export const WorkerPaidFulfillmentTriggerLive: PaidFulfillmentTriggerLayer =
  WorkerReservationFulfillmentLive;

/** Fulfills the paid reservation a queue message names, over `triggers`. */
export const consumePaidFulfillmentMessage =
  (triggers: PaidFulfillmentTriggerLayer = WorkerPaidFulfillmentTriggerLive) =>
  (message: { readonly orderId: WorkspaceReservationId }) =>
    processPaidFulfillmentMessage(message).pipe(Effect.provide(triggers));

/** How a worker tells a paid pass from a reservation, and runs each. */
const workerPaidOrders = {
  findPassPurchase: (orderId: WorkspaceReservationId) =>
    findPassPurchaseOrderId(orderId).pipe(
      Effect.provide(WorkspaceDatabase.Default)
    ),
  deliverPassPurchase: deliverPassPurchaseInWorker,
  fulfillReservation: consumePaidFulfillmentMessage(),
};

/**
 * The paid-fulfillment queue's message handler: it delivers a paid pass and
 * fulfills a paid reservation. A pass delivery that fails is redelivered with
 * backoff. One that leaves work without failing, such as an invoice another
 * run is sending, is finished by the scheduled pass reconciliation.
 */
export const consumePaidOrderMessage =
  <FindError, DeliverError, FulfillError>(paidOrders: {
    readonly findPassPurchase: (
      orderId: WorkspaceReservationId
    ) => Effect.Effect<Option.Option<OrderId>, FindError>;
    readonly deliverPassPurchase: (
      orderId: OrderId
    ) => Effect.Effect<void, DeliverError>;
    readonly fulfillReservation: (message: {
      readonly orderId: WorkspaceReservationId;
    }) => Effect.Effect<unknown, FulfillError>;
  }) =>
  (message: { readonly orderId: WorkspaceReservationId }) =>
    Effect.flatMap(
      paidOrders.findPassPurchase(message.orderId),
      Option.match({
        onNone: () => Effect.asVoid(paidOrders.fulfillReservation(message)),
        onSome: (orderId) =>
          paidOrders.deliverPassPurchase(orderId).pipe(
            Effect.mapError(
              (cause) =>
                new PaidFulfillmentPendingError({
                  orderId: message.orderId,
                  reason: "fulfillment_failed",
                  cause,
                })
            )
          ),
      })
    );

/** The same, over the worker's own database and providers. */
export const consumeWorkerPaidOrderMessage =
  consumePaidOrderMessage(workerPaidOrders);

/** The stalled paid-fulfillment reconciliation over `triggers`. */
export const runStalledPaidFulfillmentReconciliation =
  (triggers: PaidFulfillmentTriggerLayer = WorkerPaidFulfillmentTriggerLive) =>
  (input: { readonly now: Temporal.Instant; readonly limit: number }) =>
    reconcileStalledPaidFulfillments(input).pipe(Effect.provide(triggers));
