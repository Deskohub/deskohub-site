import type { WorkspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import { Context, Effect } from "effect";

export class CacheInvalidation extends Context.Service<
  CacheInvalidation,
  {
    readonly invalidate: (
      tags: readonly WorkspaceCacheTag[]
    ) => Effect.Effect<void>;
  }
>()("@deskohub-workspace/CacheInvalidation") {}

export const collectCacheInvalidation = <A, E, R>(
  mutation: Effect.Effect<A, E, R>
) =>
  Effect.suspend(() => {
    const invalidated = new Set<WorkspaceCacheTag>();
    return mutation.pipe(
      Effect.provideService(CacheInvalidation, {
        invalidate: (tags) =>
          Effect.sync(() => {
            for (const tag of tags) {
              invalidated.add(tag);
            }
          }),
      }),
      Effect.map((result) => ({ result, invalidated: [...invalidated] }))
    );
  });
