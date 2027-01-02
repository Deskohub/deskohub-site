import { Cause, Duration, Effect, Layer, Option, Schedule } from "effect";
import { waitWithinRequest } from "../../request-time";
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

/**
 * A request's answer waits this long for a message even when a slow payment
 * check used up its time, because a payment it just saved should not wait for
 * a scheduled job.
 */
const leastPublishWait = Duration.seconds(1);

/**
 * Publishes with the usual tries, for a request whose answer waits for the
 * message. A message not queued by the end of that wait fails. The queue may
 * still take it later, and its key keeps a second try from queueing it twice.
 */
const publishInRequest =
  (
    publisher: QueuePublisher["Service"]
  ): QueuePublisher["Service"]["publish"] =>
  (publication) =>
    waitWithinRequest(
      publishWithRetries(publisher, requestPublishBudget)(publication),
      { atLeast: leastPublishWait }
    ).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new QueueMessageSendError({
                topic: publication.topic,
                cause: new Cause.TimeoutError(),
              })
            ),
          onSome: Effect.succeed,
        })
      )
    );

/** A publisher that keeps a request's answer no longer than it has time. */
export const requestQueuePublisher = (publisher: QueuePublisher["Service"]) =>
  Layer.succeed(QueuePublisher, { publish: publishInRequest(publisher) });

/**
 * Publishes what a payment step collected, in the time its request has left.
 * A message a scheduled job makes up for is only logged when it can't be
 * queued, and so is every message once the payment is `recorded`: a payment
 * that was taken must not look failed. Any other one fails the step.
 */
export const publishRequestPublications = Effect.fnUntraced(function* (
  publications: readonly QueuePublication[],
  { recorded }: { readonly recorded: boolean }
) {
  if (!publications.length) return;
  const publish = publishInRequest(yield* QueuePublisher);
  yield* Effect.forEach(
    publications,
    (publication) =>
      recorded || sweptTopics.has(publication.topic)
        ? Effect.ignore(publish(publication))
        : publish(publication),
    { concurrency: "unbounded", discard: true }
  );
});
