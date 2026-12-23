import { Effect, Layer, Schedule } from "effect";
import { type QueuePublication, QueuePublisher } from "./queue-publisher";

/**
 * Records each publication instead of sending it, so the caller can publish
 * them once the call that produced them has finished.
 */
export const collectQueuePublications = (publications: QueuePublication[]) =>
  Layer.succeed(QueuePublisher, {
    publish: (publication) =>
      Effect.sync(() => {
        publications.push(publication);
        return "published" as const;
      }),
  });

/** Publishes one message, trying again a few times before it fails. */
const publishWithRetries =
  (
    publisher: QueuePublisher["Service"]
  ): QueuePublisher["Service"]["publish"] =>
  (publication) =>
    publisher.publish(publication).pipe(
      Effect.retry({
        schedule: Schedule.exponential("100 millis"),
        times: 3,
      }),
      Effect.tapError((cause) =>
        Effect.logError("Queue message could not be published", {
          topic: publication.topic,
          cause,
        })
      )
    );

/**
 * Sends each publication at once with the same retries, so the step that
 * produced it fails when its message can't be queued.
 */
export const retryingQueuePublisher = (publisher: QueuePublisher["Service"]) =>
  Layer.succeed(QueuePublisher, { publish: publishWithRetries(publisher) });

/**
 * Publishes collected queue messages under their original idempotency keys.
 * A message that still fails after retries fails the caller, so none is
 * dropped silently.
 */
export const publishQueuePublications = Effect.fnUntraced(function* (
  publications: readonly QueuePublication[]
) {
  if (!publications.length) return;
  const publisher = yield* QueuePublisher;
  yield* Effect.forEach(publications, publishWithRetries(publisher), {
    concurrency: "unbounded",
    discard: true,
  });
});
