import type { WorkspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import { Context, Effect } from "effect";

export interface CacheTagExpiryAdapter {
  readonly expire: (tags: readonly WorkspaceCacheTag[]) => Effect.Effect<void>;
}

const cacheTagExpiryKey = Symbol.for("@deskohub-workspace/CacheTagExpiry");

// Held on globalThis: the host registers its adapter from its own module
// instance, as the Next app does from `instrumentation.ts`.
type GlobalWithCacheTagExpiry = typeof globalThis & {
  [cacheTagExpiryKey]?: CacheTagExpiryAdapter;
};

/**
 * Makes later cache-tag expiry in this process go through `adapter`. A host
 * with a tagged frontend cache, such as the Next app, registers one; a host
 * without one, such as the Cloud Run API, leaves expiry a no-op.
 */
export const registerCacheTagExpiry = (
  adapter: CacheTagExpiryAdapter
): void => {
  const processGlobals: GlobalWithCacheTagExpiry = globalThis;
  processGlobals[cacheTagExpiryKey] = adapter;
};

/**
 * Expires tagged frontend cache entries outside a request's invalidation
 * collector. Defaults to the adapter the host registered, read on each call,
 * and does nothing when none is registered.
 */
export const CacheTagExpiry = Context.Reference<CacheTagExpiryAdapter>(
  "@deskohub-workspace/CacheTagExpiry",
  {
    defaultValue: () => ({
      expire: (tags) =>
        Effect.suspend(() => {
          const processGlobals: GlobalWithCacheTagExpiry = globalThis;
          return processGlobals[cacheTagExpiryKey]?.expire(tags) ?? Effect.void;
        }),
    }),
  }
);

export const expireCacheTags = (tags: readonly WorkspaceCacheTag[]) =>
  Effect.flatMap(CacheTagExpiry, (expiry) => expiry.expire(tags));
