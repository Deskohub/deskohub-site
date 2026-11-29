import {
  cacheInvalidationMaxAttempts,
  deliverFrontendInvalidation,
} from "@deskohub/workspace-backend/shared/frontend-invalidation-delivery";
import { CacheInvalidationRequest } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Option, Schema } from "effect";
import { env } from "@/env";
import { defineCloudTasksQueueRoute } from "@/shared/backend/queue/cloud-tasks-queue-consumer";
import { cacheInvalidationTopic } from "@/shared/backend/queue/frontend-invalidation-client";

const decodeRequest = Schema.decodeUnknownOption(CacheInvalidationRequest);
export const POST = defineCloudTasksQueueRoute(
  "cacheInvalidationQueue",
  cacheInvalidationTopic,
  Effect.fn("cache.consumeFrontendInvalidation")(function* (delivery) {
    const body = decodeRequest(delivery.payload);
    if (Option.isNone(body)) {
      return { _tag: "Invalid" } as const;
    }

    return yield* deliverFrontendInvalidation(body.value, {
      origin: env.WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN,
      preview: env.VERCEL_ENV === "preview",
      bypass: env.VERCEL_AUTOMATION_BYPASS_SECRET,
    }).pipe(
      Effect.as({ _tag: "Handled" } as const),
      Effect.catch(() => {
        const exhausted =
          delivery.deliveryCount >= cacheInvalidationMaxAttempts;
        const log = exhausted
          ? Effect.logError("Cache invalidation delivery exhausted").pipe(
              Effect.annotateLogs({
                event: "cache_invalidation_exhausted",
                tags: body.value.tags,
              })
            )
          : Effect.void;
        return log.pipe(
          Effect.as({
            _tag: "Failed",
            reason: "transient_failure",
            action: exhausted
              ? { _tag: "Acknowledge" }
              : { _tag: "RetryDefault" },
          } as const)
        );
      })
    );
  })
);
