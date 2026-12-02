import {
  CacheInvalidationRequest,
  type WorkspaceCacheTag,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Data, Effect, Exit, Layer, Option, Schema } from "effect";
import { QueuePublisher } from "./backend/queue/queue-publisher";
import {
  CacheInvalidation,
  collectCacheInvalidationExit,
} from "./cache-invalidation";

/**
 * Queue side of frontend cache invalidation. Backend code that runs away from
 * the Next app (RPC handlers, gateway surfaces, Cloud Run workers) publishes
 * tag batches to `workspace-cache-invalidation`; the worker route forwards each
 * batch to the app's `/api/internal/cache-invalidations`, which expires the
 * tags with Next.
 *
 * Only cache tags travel on this queue. `revalidateLocalizedPath` has no tag
 * equivalent, and `CacheInvalidationRequest` has no path kind yet, so path
 * invalidations stay in the Next app until that contract gains one.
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

/**
 * Publishes one deduplicated tag batch, keyed by `generation` so a retried
 * publish is a no-op. An empty batch publishes nothing.
 */
export const enqueueCacheInvalidation = Effect.fn(
  "cache.enqueueCacheInvalidation"
)(function* (tags: readonly WorkspaceCacheTag[], generation: string) {
  if (tags.length === 0) {
    return;
  }
  const body = decodeRequest({ tags: [...new Set(tags)] });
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
      enqueueCacheInvalidation(tags, crypto.randomUUID()).pipe(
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

/**
 * Collects a mutation's cache tags for its RPC caller to expire. A failed
 * mutation answers with an error, which carries no tags, so the writes it
 * made before failing are queued for the frontend instead.
 */
export const collectCacheInvalidationQueuingFailures = <A, E, R>(
  mutation: Effect.Effect<A, E, R>
) =>
  collectCacheInvalidationExit(mutation).pipe(
    Effect.flatMap(({ exit, invalidated }) =>
      Exit.match(exit, {
        onSuccess: (result) => Effect.succeed({ result, invalidated }),
        onFailure: (cause) =>
          enqueueCacheInvalidation(invalidated, crypto.randomUUID()).pipe(
            Effect.tapError((error) =>
              Effect.logWarning("Cache invalidation enqueue failed", {
                tags: invalidated,
                cause: error,
              })
            ),
            Effect.ignore,
            Effect.andThen(Effect.failCause(cause))
          ),
      })
    )
  );
