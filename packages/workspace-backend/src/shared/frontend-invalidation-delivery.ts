import type { CacheInvalidationRequest } from "@deskohub/workspace-rpc/cache-tags";
import { Data, Effect } from "effect";

export const cacheInvalidationMaxAttempts = 5;

const metadataIdentity =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";

class CacheInvalidationDeliveryFailed extends Data.TaggedError(
  "CacheInvalidationDeliveryFailed"
)<{ readonly reason: "config" | "identity" | "frontend" }> {}

export const deliverFrontendInvalidation = Effect.fn(
  "cache.deliverFrontendInvalidation"
)(function* (
  body: typeof CacheInvalidationRequest.Type,
  settings: {
    readonly origin: string | undefined;
    readonly preview: boolean;
    readonly bypass: string | undefined;
  }
) {
  const { origin, preview, bypass } = settings;
  const frontend = origin === undefined ? null : URL.parse(origin);
  if (
    frontend === null ||
    frontend.protocol !== "https:" ||
    frontend.origin !== origin ||
    (preview && !bypass)
  ) {
    return yield* new CacheInvalidationDeliveryFailed({ reason: "config" });
  }

  yield* Effect.tryPromise({
    try: async (signal) => {
      const identityUrl = new URL(metadataIdentity);
      identityUrl.searchParams.set("audience", frontend.origin);
      identityUrl.searchParams.set("format", "full");
      const response = await fetch(identityUrl, {
        headers: { "Metadata-Flavor": "Google" },
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        throw new CacheInvalidationDeliveryFailed({ reason: "identity" });
      }
      return response.text();
    },
    catch: () => new CacheInvalidationDeliveryFailed({ reason: "identity" }),
  }).pipe(
    Effect.flatMap((token) =>
      Effect.tryPromise({
        try: (signal) =>
          fetch(new URL("/api/internal/cache-invalidations", frontend), {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              ...(preview &&
                bypass && { "x-vercel-protection-bypass": bypass }),
            },
            body: JSON.stringify(body),
            redirect: "error",
            signal,
          }),
        catch: () =>
          new CacheInvalidationDeliveryFailed({ reason: "frontend" }),
      })
    ),
    Effect.flatMap((response) =>
      response.ok
        ? Effect.void
        : new CacheInvalidationDeliveryFailed({ reason: "frontend" })
    ),
    Effect.timeout("20 seconds")
  );
});
