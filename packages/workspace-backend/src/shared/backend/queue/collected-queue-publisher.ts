import { Effect, Layer } from "effect";
import { type QueuePublication, QueuePublisher } from "./queue-publisher";

/**
 * Records each publication instead of sending it, so the caller can hand
 * them to the runtime that owns the live queue topics.
 */
export const collectQueuePublications = (publications: QueuePublication[]) =>
  Layer.succeed(QueuePublisher, {
    publish: (publication) =>
      Effect.sync(() => {
        publications.push(publication);
        return "published" as const;
      }),
  });
