import "server-only";

import type { CacheTagExpiryAdapter } from "@deskohub/workspace-backend/shared/cache-tag-expiry";
import { Data, Effect } from "effect";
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
 * Marks a page read's stale tags after the response, because a page can't
 * refresh tags while it renders. The next visit still reads the old entry
 * while Next replaces it.
 */
export const revalidateInvalidatedTagsAfterResponse = <A>({
  result,
  invalidated,
}: InvalidatingAnswer<A>) =>
  Effect.sync(() => {
    if (invalidated.length > 0) {
      after(() => {
        for (const tag of invalidated) revalidateTag(tag, "max");
      });
    }
    return result;
  });

/**
 * Expires stale tags without re-rendering the current page, for a page that
 * settles an order as it loads. A refresh Next refuses is logged and skipped.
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
