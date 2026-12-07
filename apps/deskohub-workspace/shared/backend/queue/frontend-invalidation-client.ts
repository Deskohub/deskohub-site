import { collectCacheInvalidationExit } from "@deskohub/workspace-backend/shared/cache-invalidation";
import {
  CacheInvalidationEnqueueRejected,
  enqueueCacheInvalidation,
} from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";
import type { WorkspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Exit } from "effect";
import { env } from "@/env";

export { ConfiguredCloudTasksPublisher as CloudTasksInvalidationPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
export {
  cacheInvalidationTopic,
  reservationInvalidationTags,
} from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";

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
  yield* enqueueCacheInvalidation({ tags }, generation);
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
