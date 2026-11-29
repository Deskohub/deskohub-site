import type { WorkspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import { Context, Effect, Exit } from "effect";

export class CacheInvalidation extends Context.Service<
  CacheInvalidation,
  {
    readonly invalidate: (
      tags: readonly WorkspaceCacheTag[]
    ) => Effect.Effect<void>;
  }
>()("@deskohub-workspace/CacheInvalidation") {}

export const collectCacheInvalidationExit = <A, E, R>(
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
      Effect.exit,
      Effect.map((exit) => ({ exit, invalidated: [...invalidated] }))
    );
  });

export const collectCacheInvalidation = <A, E, R>(
  mutation: Effect.Effect<A, E, R>
) =>
  collectCacheInvalidationExit(mutation).pipe(
    Effect.flatMap(({ exit, invalidated }) =>
      Exit.map(exit, (result) => ({ result, invalidated }))
    )
  );
