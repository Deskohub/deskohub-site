import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer } from "effect";
import type { FulfillmentLedger } from "../features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { processPaidFulfillmentMessage } from "../features/checkout/backend/fulfillment/paid-fulfillment-queue-consumer";
import { reconcileStalledPaidFulfillments } from "../features/checkout/backend/fulfillment/paid-fulfillment-reconciliation";
import type { ReservationFulfillment } from "../features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { StandaloneBackendHost } from "../standalone-backend-host";
import { WorkerReservationFulfillmentLive } from "./reservation-fulfillment-live";

/** What the paid-fulfillment triggers run over; routes inject it in tests. */
export type PaidFulfillmentTriggerLayer = Layer.Layer<
  ReservationFulfillment | FulfillmentLedger,
  unknown
>;

/** The workers' fulfillment and ledger, built per run. */
export const WorkerPaidFulfillmentTriggerLive: PaidFulfillmentTriggerLayer =
  WorkerReservationFulfillmentLive.pipe(Layer.provide(StandaloneBackendHost));

/** The paid-fulfillment queue's message handler over `triggers`. */
export const consumePaidFulfillmentMessage =
  (triggers: PaidFulfillmentTriggerLayer = WorkerPaidFulfillmentTriggerLive) =>
  (message: { readonly orderId: WorkspaceReservationId }) =>
    processPaidFulfillmentMessage(message).pipe(Effect.provide(triggers));

/** The stalled paid-fulfillment reconciliation over `triggers`. */
export const runStalledPaidFulfillmentReconciliation =
  (triggers: PaidFulfillmentTriggerLayer = WorkerPaidFulfillmentTriggerLive) =>
  (input: { readonly now: Temporal.Instant; readonly limit: number }) =>
    reconcileStalledPaidFulfillments(input).pipe(Effect.provide(triggers));
