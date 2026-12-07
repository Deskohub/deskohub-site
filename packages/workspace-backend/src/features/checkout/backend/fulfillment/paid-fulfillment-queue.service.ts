import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Context, Data, type Effect } from "effect";

/**
 * The fulfillment of a paid order, or the replacement invoice a restored
 * reservation is owed. A run for an order already fulfilled issues and sends
 * its invoice alone, so a replacement reuses the order's message.
 */
export type PaidFulfillmentRequest = {
  readonly orderId: WorkspaceReservationId;
  /** The cancelled invoice a restore replaces; set only for that retry. */
  readonly replacesInvoiceId?: InvoiceId;
};

export class PaidFulfillmentQueueError extends Data.TaggedError(
  "PaidFulfillmentQueueError"
)<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface IPaidFulfillmentQueueService {
  readonly enqueue: (
    input: PaidFulfillmentRequest
  ) => Effect.Effect<void, PaidFulfillmentQueueError>;
}

/**
 * Defers paid-order fulfillment to a durable queue so request paths that learn
 * about a payment (the status page, hold cleanup) never run Dotypos, access
 * code, email, and invoice work inline. The consumer retries until
 * fulfillment leaves the pending states.
 */
export class PaidFulfillmentQueueService extends Context.Service<
  PaidFulfillmentQueueService,
  IPaidFulfillmentQueueService
>()("PaidFulfillmentQueueService") {}
