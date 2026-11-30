import "server-only";

import {
  cloudTasksAcknowledgement,
  cloudTasksDeliveryMetadata,
  cloudTasksLogAnnotations,
  cloudTasksResponse,
  cloudTasksRetryResponse,
  readJsonBody,
  reservationWriteTopics,
} from "@deskohub/workspace-backend/shared/backend/queue/cloud-tasks-delivery";
import { Effect, Option, type Schema } from "effect";
import { env } from "@/env";
import { cloudTasksInvoker } from "@/shared/backend/google-cloud/google-invokers";
import {
  defineServiceRoute,
  requireGoogleInvoker,
} from "@/shared/backend/service-route";
import {
  CloudTasksInvalidationPublisher,
  reservationInvalidationTags,
  runWithFrontendInvalidation,
} from "./frontend-invalidation-client";
import {
  type QueueConsumer,
  queueDeliveryModeForStage,
} from "./queue-consumer";
import type { WorkspaceQueueTopic } from "./workspace-queue-topics";

/**
 * A Cloud Tasks queue handler on the private tasks worker. It accepts only the
 * tasks invoker's Google-signed OIDC token, then runs `consume` with the task
 * body as the payload of `topic`. An unreadable body is acknowledged, as an
 * undecodable payload is.
 */
export const defineCloudTasksQueueRoute = (
  operation: string,
  topic: WorkspaceQueueTopic,
  consume: QueueConsumer<never>
) =>
  defineServiceRoute(operation, (request) =>
    requireGoogleInvoker(request, cloudTasksInvoker()).pipe(
      Effect.andThen(
        // Task headers are logged only after the request is authenticated.
        readJsonBody(request).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.logWarning(
                  "Cloud Tasks queue message ignored: body is not JSON"
                ).pipe(Effect.as(cloudTasksAcknowledgement("invalid"))),
              onSome: Effect.fnUntraced(function* (payload: Schema.Json) {
                const metadata = cloudTasksDeliveryMetadata(
                  request.headers,
                  topic
                );
                const operation = consume(
                  { payload, ...metadata },
                  queueDeliveryModeForStage(env.VERCEL_ENV)
                );
                if (!env.WORKSPACE_TASKS_PROJECT_ID) {
                  return yield* operation.pipe(Effect.map(cloudTasksResponse));
                }
                return yield* runWithFrontendInvalidation(
                  operation,
                  `${metadata.topic}:${metadata.messageId}:${metadata.deliveryCount}`,
                  metadata.deliveryCount > 1 &&
                    reservationWriteTopics.has(topic)
                    ? reservationInvalidationTags
                    : []
                ).pipe(
                  Effect.provide(CloudTasksInvalidationPublisher),
                  Effect.map(cloudTasksResponse)
                );
              }),
            })
          ),
          Effect.catch((error) =>
            Effect.logWarning("Cloud Tasks queue delivery failed", {
              cause: error,
            }).pipe(Effect.as(cloudTasksRetryResponse()))
          ),
          Effect.annotateLogs(cloudTasksLogAnnotations(request.headers))
        )
      )
    )
  );
