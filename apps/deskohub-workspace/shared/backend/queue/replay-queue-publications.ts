import { Effect, Schedule } from "effect";
import { type QueuePublication, QueuePublisher } from "./queue-publisher";
import { VercelQueuePublisher } from "./vercel-queue-publisher";

/**
 * Publishes to Vercel Queues the queue messages a backend call returned
 * instead of sending, under their original idempotency keys. The Workspace
 * backend now publishes its own messages to Cloud Tasks and returns none;
 * this covers a backend revision that still returns them until the Vercel
 * Queues drain and are retired. A message that still fails after retries
 * fails the caller, so none is dropped silently.
 */
export const replayQueuePublications = Effect.fnUntraced(
  function* (publications: readonly QueuePublication[]) {
    if (!publications.length) return;
    const publisher = yield* QueuePublisher;
    yield* Effect.forEach(
      publications,
      (publication) =>
        publisher.publish(publication).pipe(
          Effect.retry({
            schedule: Schedule.exponential("100 millis"),
            times: 3,
          })
        ),
      { concurrency: "unbounded", discard: true }
    );
  },
  (effect) => effect.pipe(Effect.provide(VercelQueuePublisher))
);
