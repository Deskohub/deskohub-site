import { expect, test } from "bun:test";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Exit } from "effect";
import {
  CacheInvalidation,
  collectCacheInvalidationExit,
} from "./cache-invalidation";

test("keeps deduplicated tags from a failed write's finalizer", async () => {
  const tag = workspaceCacheTag(workspaceCacheTags.reservations);
  const failure = new Error("provider timed out");
  const mutation = Effect.fail(failure).pipe(
    Effect.ensuring(
      Effect.flatMap(CacheInvalidation, ({ invalidate }) =>
        invalidate([tag, tag])
      )
    )
  );
  const { exit, invalidated } = await Effect.runPromise(
    collectCacheInvalidationExit(mutation)
  );
  expect(exit).toEqual(Exit.fail(failure));
  expect(invalidated).toEqual([tag]);
});
