import {
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { Context, Data, Duration, Effect, Layer, Schema } from "effect";
import { QueuePublisher } from "../../../../shared/backend/queue/queue-publisher";
import { defineQueueTopic } from "../../../../shared/backend/queue/queue-topic";

interface LatePaymentRecoveryPublication {
  readonly paymentAttemptId: PaymentAttemptId;
  /** When a sweep found that the recovery's own message was lost or spent. */
  readonly requeuedAt?: Temporal.Instant;
}

/**
 * One message per payment attempt: the key is the recovery's idempotency. The
 * queue drops a repeated key for a day, even after its task ran out of
 * retries, so a requeued recovery gets a key of its own each hour. The
 * recovery's claim keeps two messages from settling one payment twice.
 */
export const latePaymentRecoveryTopic = defineQueueTopic({
  topic: "workspace-late-payment-recovery",
  label: "Late-payment recovery",
  message: Schema.toStandardSchemaV1(
    Schema.Struct({ paymentAttemptId: paymentAttemptIdSchema })
  ),
  publish: ({
    paymentAttemptId,
    requeuedAt,
  }: LatePaymentRecoveryPublication) => ({
    message: { paymentAttemptId },
    key: requeuedAt
      ? `late-payment-recovery:${paymentAttemptId}:requeued:${Math.floor(requeuedAt.epochMilliseconds / Duration.toMillis(Duration.hours(1)))}`
      : `late-payment-recovery:${paymentAttemptId}`,
  }),
  retention: Duration.days(7),
});

class LatePaymentRecoveryQueueError extends Data.TaggedError(
  "LatePaymentRecoveryQueueError"
)<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export interface ILatePaymentRecoveryQueueService {
  readonly enqueue: (
    input: LatePaymentRecoveryPublication
  ) => Effect.Effect<void, LatePaymentRecoveryQueueError>;
}

export class LatePaymentRecoveryQueueService extends Context.Service<
  LatePaymentRecoveryQueueService,
  ILatePaymentRecoveryQueueService
>()("LatePaymentRecoveryQueueService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const publisher = yield* QueuePublisher;
      return {
        enqueue: Effect.fn("latePaymentRecoveryQueue.enqueue")(
          function* (input) {
            yield* latePaymentRecoveryTopic.publish(input).pipe(
              Effect.provideService(QueuePublisher, publisher),
              Effect.mapError(
                (error) =>
                  new LatePaymentRecoveryQueueError({
                    message: "Late-payment recovery could not be enqueued.",
                    cause: error.cause,
                  })
              )
            );
          }
        ),
      };
    })
  );
}
