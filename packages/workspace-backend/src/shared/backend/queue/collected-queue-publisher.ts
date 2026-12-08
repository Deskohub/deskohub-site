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
  yield* Effect.forEach(
    publications,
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
      ),
    { concurrency: "unbounded", discard: true }
  );
});
