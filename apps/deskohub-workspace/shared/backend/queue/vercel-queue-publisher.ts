import { Data, Effect, Layer } from "effect";
import {
  QueueMessageSendError,
  QueuePublisher,
  type QueuePublishOutcome,
} from "./queue-publisher";

class DuplicateQueueMessageError extends Data.TaggedError(
  "DuplicateQueueMessageError"
) {}

// Feature modules also expose Layers that a worker can build with another
// publisher, and request boundaries provide this Layer to reads that never
// publish. Building it stays synchronous; the SDK loads on the first publish.
export const VercelQueuePublisher = Layer.succeed(QueuePublisher, {
  publish: ({ topic, message, options }) =>
    Effect.promise(() => import("@vercel/queue")).pipe(
      Effect.flatMap(({ DuplicateMessageError, send }) =>
        Effect.tryPromise({
          try: () => send(topic, message, options),
          catch: (cause) =>
            cause instanceof DuplicateMessageError
              ? new DuplicateQueueMessageError()
              : new QueueMessageSendError({ topic, cause }),
        })
      ),
      Effect.as<QueuePublishOutcome>("published"),
      Effect.catchTag("DuplicateQueueMessageError", () =>
        Effect.succeed<QueuePublishOutcome>("duplicate")
      )
    ),
});
