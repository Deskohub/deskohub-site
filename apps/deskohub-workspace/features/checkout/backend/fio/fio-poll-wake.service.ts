import { FioPollWake } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-poll-wake.service";

export { fioPollDeliveryExpiry } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-poll-wake.service";
export { FioPollWake };

import { Duration, Effect, Layer, Schema } from "effect";
import {
  QueueMessageSendError,
  QueuePublisher,
} from "@/shared/backend/queue/queue-publisher";
import { defineQueueTopic } from "@/shared/backend/queue/queue-topic";

export const fioPollMaxWindowDays = 31;

export const fioPollJobSchema = Schema.Struct({
  accountKey: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  deliveryId: Schema.String.check(Schema.isUUID(4)),
  windowDays: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: fioPollMaxWindowDays })
    )
  ),
  advanceAfter: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))
  ),
});

export type FioPollJob = typeof fioPollJobSchema.Type;

// Redelivery backs off up to 15 minutes. After an extended lack of progress,
// new demand can replace a lost job without clearing the checkpoint or gate.
export const fioPollTopic = defineQueueTopic({
  topic: "workspace-fio-account-poll",
  label: "Fio account polling",
  message: Schema.toStandardSchemaV1(fioPollJobSchema),
  publish: ({
    job,
    delay,
  }: {
    job: FioPollJob;
    delay?: Duration.Duration;
  }) => ({
    message: job,
    key: job.deliveryId,
    delay,
  }),
  retention: Duration.hours(24),
});

export const publishFioPollJob = (job: FioPollJob, delay?: Duration.Duration) =>
  fioPollTopic.publish(delay === undefined ? { job } : { job, delay }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(5),
      orElse: () =>
        Effect.fail(new QueueMessageSendError({ topic: fioPollTopic.topic })),
    })
  );

export const fioPollWake = Layer.unwrap(
  Effect.map(QueuePublisher, (publisher) =>
    FioPollWake.withPublication((job) =>
      publishFioPollJob(job).pipe(
        Effect.provideService(QueuePublisher, publisher)
      )
    )
  )
);
