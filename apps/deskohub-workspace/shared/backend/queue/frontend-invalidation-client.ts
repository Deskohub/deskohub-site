import { collectCacheInvalidationExit } from "@deskohub/workspace-backend/shared/cache-invalidation";
import {
  CacheInvalidationRequest,
  type WorkspaceCacheTag,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Data, Effect, Exit, Option, Schema } from "effect";
import { env } from "@/env";
import { QueuePublisher } from "./queue-publisher";

export { ConfiguredCloudTasksPublisher as CloudTasksInvalidationPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";

export const reservationInvalidationTags = [
  workspaceCacheTag(workspaceCacheTags.reservations),
  workspaceCacheTag(workspaceCacheTags.reservationRecords),
] as const;

export const cacheInvalidationTopic = "workspace-cache-invalidation";

class CacheInvalidationEnqueueRejected extends Data.TaggedError(
  "CacheInvalidationEnqueueRejected"
)<{ readonly reason: "invalid-batch" | "cloud-tasks-required" }> {}

const decodeRequest = Schema.decodeUnknownOption(CacheInvalidationRequest);

const enqueueFrontendInvalidation = Effect.fn(
  "cache.enqueueFrontendInvalidation"
)(function* (tags: readonly WorkspaceCacheTag[], generation: string) {
  if (tags.length === 0) {
    return;
  }
  if (env.WORKSPACE_RUNTIME_HOST !== "container") {
    return yield* new CacheInvalidationEnqueueRejected({
      reason: "cloud-tasks-required",
    });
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

/** Finish a background mutation by publishing its deduplicated invalidations. */
export const runWithFrontendInvalidation = <A, E, R>(
  mutation: Effect.Effect<A, E, R>,
  generation: string,
  replayTags: readonly WorkspaceCacheTag[] = []
) =>
  Effect.uninterruptibleMask((restore) =>
    collectCacheInvalidationExit(restore(mutation)).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* ({
          exit,
          invalidated,
        }: {
          exit: Exit.Exit<A, E>;
          invalidated: readonly WorkspaceCacheTag[];
        }) {
          const publish = enqueueFrontendInvalidation(
            [...replayTags, ...invalidated],
            generation
          );
          if (Exit.isSuccess(exit)) {
            return yield* publish.pipe(Effect.as(exit.value));
          }
          return yield* publish.pipe(
            Effect.catch(() =>
              Effect.logError(
                "Cache invalidation enqueue failed after a failed mutation"
              )
            ),
            Effect.andThen(exit)
          );
        })
      )
    )
  );
