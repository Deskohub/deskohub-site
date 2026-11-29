import {
  PaidFulfillmentQueueError,
  type PaidFulfillmentRequest,
  PaidFulfillmentQueueService as QueueService,
} from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue.service";
import { Duration, Effect, Layer, Schema } from "effect";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import { defineQueueTopic } from "@/shared/backend/queue/queue-topic";

export { PaidFulfillmentQueueError };

/**
 * One message per order: the key is the order's fulfillment idempotency. A
 * replacement's key names the invoice it replaces, so the order's earlier
 * message, still retained, doesn't absorb it, and each replacement runs once.
 */
export const paidFulfillmentTopic = defineQueueTopic({
  topic: "workspace-paid-fulfillment",
  label: "Paid fulfillment",
  message: Schema.toStandardSchemaV1(
    Schema.Struct({ orderId: workspaceReservationIdSchema })
  ),
  publish: (input: PaidFulfillmentRequest) => ({
    message: { orderId: input.orderId },
    key: input.replacesInvoiceId
      ? `paid-fulfillment:${input.orderId}:replacing:${input.replacesInvoiceId}`
      : `paid-fulfillment:${input.orderId}`,
  }),
  retention: Duration.hours(24),
});

export class PaidFulfillmentQueueService extends QueueService {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const publisher = yield* QueuePublisher;
      return {
        enqueue: Effect.fn("paidFulfillmentQueue.enqueue")(function* (input) {
          yield* paidFulfillmentTopic.publish(input).pipe(
            Effect.provideService(QueuePublisher, publisher),
            Effect.mapError(
              (error) =>
                new PaidFulfillmentQueueError({
                  message: "Paid fulfillment could not be enqueued.",
                  cause: error.cause,
                })
            )
          );
        }),
      };
    })
  );
}
