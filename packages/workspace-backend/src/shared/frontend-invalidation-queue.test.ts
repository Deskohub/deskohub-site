import { expect, test } from "bun:test";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer } from "effect";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "./backend/queue/queue-publisher";
import { CacheInvalidation } from "./cache-invalidation";
import {
  cacheInvalidationTopic,
  enqueueCacheInvalidation,
  QueuedCacheInvalidation,
  reservationInvalidationTags,
} from "./frontend-invalidation-queue";

const recordingPublisher = (fail = false) => {
  const published: QueuePublication[] = [];
  const layer = Layer.succeed(QueuePublisher, {
    publish: (publication) =>
      fail
        ? Effect.fail(new QueueMessageSendError({ topic: publication.topic }))
        : Effect.sync(() => {
            published.push(publication);
            return "published" as const;
          }),
  });
  return { published, layer };
};

const reservations = workspaceCacheTag(workspaceCacheTags.reservations);

test("reservation replay tags cover reservations and their records", () => {
  expect(reservationInvalidationTags).toEqual([
    reservations,
    workspaceCacheTag(workspaceCacheTags.reservationRecords),
  ]);
});

test("publishes a deduplicated batch keyed by its generation", async () => {
  const { published, layer } = recordingPublisher();
  await Effect.runPromise(
    enqueueCacheInvalidation(
      { tags: [reservations, reservations] },
      "gen-1"
    ).pipe(Effect.provide(layer))
  );
  expect(published).toEqual([
    {
      topic: cacheInvalidationTopic,
      message: { tags: [reservations] },
      options: { idempotencyKey: "gen-1" },
    },
  ]);
});

test("publishes a paths-only batch without tags", async () => {
  const { published, layer } = recordingPublisher();
  await Effect.runPromise(
    enqueueCacheInvalidation(
      { tags: [], paths: ["/en-US/admin", "/en-US/admin"] },
      "gen-1"
    ).pipe(Effect.provide(layer))
  );
  expect(published.map((publication) => publication.message)).toEqual([
    { paths: ["/en-US/admin"] },
  ]);
});

test("publishes nothing for an empty batch", async () => {
  const { published, layer } = recordingPublisher();
  await Effect.runPromise(
    enqueueCacheInvalidation({ tags: [], paths: [] }, "gen-1").pipe(
      Effect.provide(layer)
    )
  );
  expect(published).toEqual([]);
});

test("the queued port publishes each invalidation with a fresh key", async () => {
  const { published, layer } = recordingPublisher();
  await Effect.runPromise(
    Effect.gen(function* () {
      const cache = yield* CacheInvalidation;
      yield* cache.invalidate([reservations]);
      yield* cache.invalidate([reservations]);
    }).pipe(Effect.provide(QueuedCacheInvalidation.pipe(Layer.provide(layer))))
  );
  expect(published.map((publication) => publication.message)).toEqual([
    { tags: [reservations] },
    { tags: [reservations] },
  ]);
  expect(published[0]?.options.idempotencyKey).not.toBe(
    published[1]?.options.idempotencyKey
  );
});

test("the queued port does not fail the caller when publishing fails", async () => {
  const { layer } = recordingPublisher(true);
  await Effect.runPromise(
    Effect.flatMap(CacheInvalidation, (cache) =>
      cache.invalidate([reservations])
    ).pipe(Effect.provide(QueuedCacheInvalidation.pipe(Layer.provide(layer))))
  );
});
