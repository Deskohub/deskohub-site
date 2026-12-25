import "server-only";

import type { CacheTagExpiryAdapter } from "@deskohub/workspace-backend/shared/cache-tag-expiry";
import { Data, Effect, Exit } from "effect";
import { revalidateTag, updateTag } from "next/cache";
import { after } from "next/server";

class CacheInvalidationError extends Data.TaggedError(
  "CacheInvalidationError"
)<{
  readonly tag: string;
  readonly cause: unknown;
}> {}

/**
 * Marks tagged cache entries stale now so the next read refreshes them.
 *
 * Uses a one-second expiry rather than `expire: 0`, which would also make a
 * calling Server Action re-render the current page. Next rejects calls outside
 * a request or inside a cache scope; those are logged and ignored so cache
 * upkeep never fails the write that triggered it.
 */
const expireCacheTag = Effect.fn("expireCacheTag")((tag: string) =>
  Effect.try({
    try: () => revalidateTag(tag, { expire: 1 }),
    catch: (cause) => new CacheInvalidationError({ tag, cause }),
  }).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Cache tag invalidation failed", { tag, cause })
    ),
    Effect.ignore
  )
);

/** Expires Workspace cache tags through Next's tagged cache. */
export const NextCacheTagExpiry: CacheTagExpiryAdapter = {
  expire: (tags) => Effect.forEach(tags, expireCacheTag, { discard: true }),
};

/** A backend answer with the cache tags its work made stale. */
interface InvalidatingAnswer<A> {
  readonly result: A;
  readonly invalidated: readonly string[];
}

/**
 * Refreshes a Server Action's stale tags in place, so the page the action
 * returns to already reads the change. Only a Server Action may call it.
 */
export const updateInvalidatedTags = <A>({
  result,
  invalidated,
}: InvalidatingAnswer<A>) =>
  Effect.sync(() => {
    for (const tag of invalidated) updateTag(tag);
    return result;
  });

/**
 * Runs a page's read, then marks the tags it made stale after the response,
 * because Next refuses to refresh tags while a page renders. The next visit
 * still reads the old entry while Next replaces it.
 *
 * It registers with Next before the read, because Next also refuses the
 * refresh when `after` is first called once the visitor has already left.
 */
export const revalidateInvalidatedTagsAfterResponse = <A, E, R>(
  read: Effect.Effect<InvalidatingAnswer<A>, E, R>
) =>
  Effect.suspend(() => {
    const stale = Promise.withResolvers<readonly string[]>();
    after(async () => {
      for (const tag of await stale.promise) revalidateTag(tag, "max");
    });
    return read.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() =>
          stale.resolve(Exit.isSuccess(exit) ? exit.value.invalidated : [])
        )
      ),
      Effect.map(({ result }) => result)
    );
  });

/**
 * Expires an action's or route handler's stale tags without re-rendering the
 * current page. A refresh Next refuses is logged and skipped, and Next refuses
 * every one while a page renders, so a page read uses
 * `revalidateInvalidatedTagsAfterResponse`.
 */
export const expireInvalidatedTags = <A>({
  result,
  invalidated,
}: InvalidatingAnswer<A>) =>
  Effect.as(
    Effect.forEach(invalidated, expireCacheTag, { discard: true }),
    result
  );

/**
 * Expires a webhook's stale tags at once, so no later read serves the old
 * entry. A refresh Next refuses fails the webhook, which its sender retries.
 */
export const expireInvalidatedTagsNow = <A>({
  result,
  invalidated,
}: InvalidatingAnswer<A>) =>
  Effect.sync(() => {
    for (const tag of invalidated) revalidateTag(tag, { expire: 0 });
    return result;
  });
