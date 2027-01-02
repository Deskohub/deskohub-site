import "server-only";

import {
  deliverCloudTask,
  reservationWriteTopics,
} from "@deskohub/workspace-backend/shared/backend/queue/cloud-tasks-delivery";
import { Effect } from "effect";
import { backendEnv, env } from "@/env";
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
      // Task headers are logged only after the request is authenticated.
      Effect.andThen(
        deliverCloudTask(
          request,
          topic,
          consume,
          queueDeliveryModeForStage(env.VERCEL_ENV),
          (operation, metadata) =>
            backendEnv.WORKSPACE_TASKS_PROJECT_ID
              ? runWithFrontendInvalidation(
                  operation,
                  `${metadata.topic}:${metadata.messageId}:${metadata.deliveryCount}`,
                  metadata.deliveryCount > 1 &&
                    reservationWriteTopics.has(topic)
                    ? reservationInvalidationTags
                    : []
                ).pipe(Effect.provide(CloudTasksInvalidationPublisher))
              : operation
        )
      )
    )
  );
