import { Duration, Effect, Layer, Schedule } from "effect";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "./queue-publisher";
import type { WorkspaceQueueTopic } from "./workspace-queue-topics";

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
 * How long a request tries to queue one message. One Cloud Tasks request may
 * take this long, so its retries never keep a customer waiting further.
 */
export const requestPublishBudget = Duration.seconds(10);

/**
 * Publishes one message, trying again a few times before it fails. `within`
 * bounds all of its tries together.
 */
const publishWithRetries =
  (
    publisher: QueuePublisher["Service"],
    within?: Duration.Duration
  ): QueuePublisher["Service"]["publish"] =>
  (publication) =>
    publisher.publish(publication).pipe(
      Effect.retry({
        schedule: Schedule.exponential("100 millis"),
        times: 3,
      }),
      (tries) =>
        within === undefined
          ? tries
          : tries.pipe(
              Effect.timeout(within),
              Effect.catchTag("TimeoutError", (cause) =>
                Effect.fail(
                  new QueueMessageSendError({ topic: publication.topic, cause })
                )
              )
            ),
      Effect.tapError((cause) =>
        Effect.logError("Queue message could not be published", {
          topic: publication.topic,
          cause,
        })
      )
    );

/**
 * Sends each publication at once with the same retries, so the step that
 * produced it fails when its message can't be queued. `within` bounds all of
 * a message's tries together, for a step a customer waits on.
 */
export const retryingQueuePublisher = (
  publisher: QueuePublisher["Service"],
  { within }: { readonly within?: Duration.Duration } = {}
) =>
  Layer.succeed(QueuePublisher, {
    publish: publishWithRetries(publisher, within),
  });

/**
 * Publishes collected queue messages under their original idempotency keys.
 * A message that still fails after retries, or within
 * {@link requestPublishBudget}, fails the caller, so none is dropped silently.
 */
export const publishQueuePublications = Effect.fnUntraced(function* (
  publications: readonly QueuePublication[]
) {
  if (!publications.length) return;
  const publisher = yield* QueuePublisher;
  yield* Effect.forEach(
    publications,
    publishWithRetries(publisher, requestPublishBudget),
    {
      concurrency: "unbounded",
      discard: true,
    }
  );
});

/**
 * Topics whose lost message a scheduled job makes up for within minutes: it
 * finds the paid order or late payment in the database and follows it up.
 */
const sweptTopics: ReadonlySet<string> = new Set<WorkspaceQueueTopic>([
  "workspace-paid-fulfillment",
  "workspace-late-payment-recovery",
]);

/**
 * Publishes what a finished payment step collected. The step's result is
 * already saved, so a message a scheduled job makes up for is only logged
 * when it can't be queued; any other one still fails the caller. A customer
 * waits on the answer, so {@link requestPublishBudget} bounds each message.
 */
export const publishPaymentPublications = Effect.fnUntraced(function* (
  publications: readonly QueuePublication[]
) {
  if (!publications.length) return;
  const publish = publishWithRetries(
    yield* QueuePublisher,
    requestPublishBudget
  );
  yield* Effect.forEach(
    publications,
    (publication) =>
      sweptTopics.has(publication.topic)
        ? Effect.ignore(publish(publication))
        : publish(publication),
    { concurrency: "unbounded", discard: true }
  );
});
