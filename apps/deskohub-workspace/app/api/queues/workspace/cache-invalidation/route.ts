import { CacheInvalidationRequest } from "@deskohub/workspace-rpc/cache-tags";
import { Data, Effect, Option, Schema } from "effect";
import { env } from "@/env";
import { defineCloudTasksQueueRoute } from "@/shared/backend/queue/cloud-tasks-queue-consumer";
import { cacheInvalidationTopic } from "@/shared/backend/queue/frontend-invalidation-client";

const decodeRequest = Schema.decodeUnknownOption(CacheInvalidationRequest);
const metadataIdentity =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const maxAttempts = 5;

class CacheInvalidationDeliveryFailed extends Data.TaggedError(
  "CacheInvalidationDeliveryFailed"
)<{ readonly reason: "config" | "identity" | "frontend" }> {}

const deliver = Effect.fn("cache.deliverFrontendInvalidation")(function* (
  body: typeof CacheInvalidationRequest.Type
) {
  const origin = env.WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN;
  const bypass =
    env.VERCEL_ENV === "preview"
      ? env.VERCEL_AUTOMATION_BYPASS_SECRET
      : undefined;
  if (!origin || (env.VERCEL_ENV === "preview" && !bypass)) {
    return yield* new CacheInvalidationDeliveryFailed({ reason: "config" });
  }

  yield* Effect.tryPromise({
    try: async (signal) => {
      const identityUrl = new URL(metadataIdentity);
      identityUrl.searchParams.set("audience", origin);
      identityUrl.searchParams.set("format", "full");
      const response = await fetch(identityUrl, {
        headers: { "Metadata-Flavor": "Google" },
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        throw new CacheInvalidationDeliveryFailed({ reason: "identity" });
      }
      return response.text();
    },
    catch: () => new CacheInvalidationDeliveryFailed({ reason: "identity" }),
  }).pipe(
    Effect.flatMap((token) =>
      Effect.tryPromise({
        try: (signal) =>
          fetch(new URL("/api/internal/cache-invalidations", origin), {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              ...(bypass && { "x-vercel-protection-bypass": bypass }),
            },
            body: JSON.stringify(body),
            redirect: "error",
            signal,
          }),
        catch: () =>
          new CacheInvalidationDeliveryFailed({ reason: "frontend" }),
      })
    ),
    Effect.flatMap((response) =>
      response.ok
        ? Effect.void
        : new CacheInvalidationDeliveryFailed({ reason: "frontend" })
    ),
    Effect.timeout("20 seconds")
  );
});

export const POST = defineCloudTasksQueueRoute(
  "cacheInvalidationQueue",
  cacheInvalidationTopic,
  Effect.fn("cache.consumeFrontendInvalidation")(function* (delivery) {
    const body = decodeRequest(delivery.payload);
    if (Option.isNone(body)) {
      return { _tag: "Invalid" } as const;
    }

    return yield* deliver(body.value).pipe(
      Effect.as({ _tag: "Handled" } as const),
      Effect.catch(() => {
        const exhausted = delivery.deliveryCount >= maxAttempts;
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
