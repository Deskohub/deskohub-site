import {
  CacheInvalidationRequest,
  type WorkspaceCacheTag,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Data, Effect, Layer, Option, Schema } from "effect";
import { QueuePublisher } from "./backend/queue/queue-publisher";
import { CacheInvalidation } from "./cache-invalidation";

/**
 * Queue side of frontend cache invalidation. Backend code that runs away from
 * the Next app (RPC handlers, gateway surfaces, Cloud Run workers) publishes
 * tag batches to `workspace-cache-invalidation`; the worker route forwards each
 * batch to the app's `/api/internal/cache-invalidations`, which expires the
 * tags with Next.
 *
 * A batch carries cache tags, site-relative paths for `revalidatePath`, or
 * both.
 */
export const cacheInvalidationTopic = "workspace-cache-invalidation";

/** Tags a reservation-affecting background job replays after it runs. */
export const reservationInvalidationTags = [
  workspaceCacheTag(workspaceCacheTags.reservations),
  workspaceCacheTag(workspaceCacheTags.reservationRecords),
] as const;

export class CacheInvalidationEnqueueRejected extends Data.TaggedError(
  "CacheInvalidationEnqueueRejected"
)<{ readonly reason: "invalid-batch" | "cloud-tasks-required" }> {}

const decodeRequest = Schema.decodeUnknownOption(CacheInvalidationRequest);

/** What one cache-invalidation task makes stale. */
export type CacheInvalidationBatch = {
  readonly tags: readonly WorkspaceCacheTag[];
  readonly paths?: readonly string[];
};

/**
 * Publishes one deduplicated batch, keyed by `generation` so a retried
 * publish is a no-op. An empty batch publishes nothing.
 */
export const enqueueCacheInvalidation = Effect.fn(
  "cache.enqueueCacheInvalidation"
)(function* (batch: CacheInvalidationBatch, generation: string) {
  const tags = [...new Set(batch.tags)];
  const paths = [...new Set(batch.paths ?? [])];
  if (tags.length === 0 && paths.length === 0) {
    return;
  }
  const body = decodeRequest({
    ...(tags.length > 0 && { tags }),
    ...(paths.length > 0 && { paths }),
  });
  if (Option.isNone(body)) {
    return yield* new CacheInvalidationEnqueueRejected({
      reason: "invalid-batch",
    });
  }
  const publisher = yield* QueuePublisher;
  yield* publisher.publish({
    topic: cacheInvalidationTopic,
    message: body.value,
    options: { idempotencyKey: generation },
  });
});

/**
 * Serves `CacheInvalidation` by publishing each call's tags as its own batch.
 * A failed publish is logged and ignored, so cache upkeep never fails the
 * write that triggered it.
 */
export const QueuedCacheInvalidation = Layer.effect(
  CacheInvalidation,
  Effect.map(QueuePublisher, (publisher) => ({
    invalidate: (tags: readonly WorkspaceCacheTag[]) =>
      enqueueCacheInvalidation({ tags }, crypto.randomUUID()).pipe(
        Effect.provideService(QueuePublisher, publisher),
        Effect.tapError((cause) =>
          Effect.logWarning("Cache invalidation enqueue failed", {
            tags,
            cause,
          })
        ),
        Effect.ignore
      ),
  }))
);
