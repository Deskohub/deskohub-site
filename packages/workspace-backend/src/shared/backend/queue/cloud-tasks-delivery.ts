import { Effect, Match, Option, Schema } from "effect";
import type {
  QueueConsumer,
  QueueDelivery,
  QueueDeliveryMode,
  QueueDeliveryOutcome,
} from "./queue-consumer";
import type { WorkspaceQueueTopic } from "./workspace-queue-topics";

/*
 * The Next-free core of a Cloud Tasks queue delivery: what a task's headers
 * and body mean, and how each delivery outcome answers Cloud Tasks.
 */

const parseRetryCount = (value: string | null) => {
  const count = value === null ? Number.NaN : Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
};

/**
 * The delivery metadata Cloud Tasks sends with a task. `deliveryCount` is
 * 1-based like Vercel's: `X-CloudTasks-TaskRetryCount` counts every earlier
 * dispatch, including ones answered with a 5xx, while
 * `X-CloudTasks-TaskExecutionCount` leaves those out and so never grows
 * while this adapter answers 500 for a retry.
 */
export const cloudTasksDeliveryMetadata = (
  headers: Headers,
  topic: WorkspaceQueueTopic
): Omit<QueueDelivery, "payload"> => ({
  topic,
  messageId: headers.get("x-cloudtasks-taskname") ?? "unknown",
  deliveryCount:
    parseRetryCount(headers.get("x-cloudtasks-taskretrycount")) + 1,
});

export const reservationWriteTopics: ReadonlySet<WorkspaceQueueTopic> =
  new Set<WorkspaceQueueTopic>([
    "workspace-late-payment-recovery",
    "workspace-paid-fulfillment",
    "workspace-recovery-wake",
    "workspace-reservation-hold-cleanup",
  ]);

export const cloudTasksLogAnnotations = (headers: Headers) => ({
  cloudTasksQueue: headers.get("x-cloudtasks-queuename") ?? undefined,
  cloudTasksEta: headers.get("x-cloudtasks-tasketa") ?? undefined,
});

const decodeJsonBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Json)
);

/**
 * A body that fails to arrive is retried; one that arrives but is not JSON
 * can never succeed.
 */
export const readJsonBody = (request: Request) =>
  Effect.tryPromise(() => request.text()).pipe(Effect.map(decodeJsonBody));

export const cloudTasksRetryResponse = () =>
  Response.json({ error: "Queue delivery failed" }, { status: 500 });

export const cloudTasksAcknowledgement = (
  status: "handled" | "invalid" | "acknowledged"
) => Response.json({ status });

/**
 * Cloud Tasks deletes a task on any 2xx and retries any other status with the
 * queue's backoff. It cannot honor a per-response delay, so `RetryAfter` and
 * `RetryAt` retry on that backoff too; deferring work past the queue's
 * retry horizon needs a successor task.
 */
export const cloudTasksResponse = (outcome: QueueDeliveryOutcome) =>
  Match.value(outcome).pipe(
    Match.tagsExhaustive({
      Handled: () => cloudTasksAcknowledgement("handled"),
      Invalid: () => cloudTasksAcknowledgement("invalid"),
      Failed: ({ action }) =>
        action._tag === "Acknowledge"
          ? cloudTasksAcknowledgement("acknowledged")
          : cloudTasksRetryResponse(),
    })
  );

type CloudTaskDeliveryMetadata = Omit<QueueDelivery, "payload">;

/**
 * Answer one authenticated Cloud Tasks delivery by running `consume` with the
 * task body as the payload of `topic`. `run` wraps the consumer's operation,
 * for example to publish the frontend invalidations it collected. A body that
 * is not JSON is acknowledged, as an undecodable payload is, and any failure
 * of `run` is retried.
 */
export const deliverCloudTask = <E = never, R = never>(
  request: Request,
  topic: WorkspaceQueueTopic,
  consume: QueueConsumer<never>,
  mode: QueueDeliveryMode,
  run: (
    operation: Effect.Effect<QueueDeliveryOutcome>,
    metadata: CloudTaskDeliveryMetadata
  ) => Effect.Effect<QueueDeliveryOutcome, E, R> = (operation) => operation
) =>
  readJsonBody(request).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.logWarning(
            "Cloud Tasks queue message ignored: body is not JSON"
          ).pipe(Effect.as(cloudTasksAcknowledgement("invalid"))),
        onSome: (payload) => {
          const metadata = cloudTasksDeliveryMetadata(request.headers, topic);
          return run(consume({ payload, ...metadata }, mode), metadata).pipe(
            Effect.map(cloudTasksResponse)
          );
        },
      })
    ),
    Effect.catch((error) =>
      Effect.logWarning("Cloud Tasks queue delivery failed", {
        cause: error,
      }).pipe(Effect.as(cloudTasksRetryResponse()))
    ),
    Effect.annotateLogs(cloudTasksLogAnnotations(request.headers))
  );
