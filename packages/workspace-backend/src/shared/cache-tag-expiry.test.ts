import { afterEach, expect, test } from "bun:test";
import { DotyposReservationIdSchema, DotyposService } from "@deskohub/dotypos";
import {
  type WorkspaceCacheTag,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer } from "effect";
import { CacheInvalidation } from "./cache-invalidation";
import { expireCacheTags, registerCacheTagExpiry } from "./cache-tag-expiry";
import { ReservationWriteInvalidation } from "./dotypos-reservation-write-invalidation";

const tag = workspaceCacheTag(workspaceCacheTags.reservations);

afterEach(() => registerCacheTagExpiry({ expire: () => Effect.void }));

test("does nothing until a host registers an adapter", async () => {
  await expect(Effect.runPromise(expireCacheTags([tag]))).resolves.toBe(
    undefined
  );
});

test("expires through the adapter registered after the reference was read", async () => {
  const expired: WorkspaceCacheTag[] = [];
  registerCacheTagExpiry({
    expire: (tags) => Effect.sync(() => expired.push(...tags)),
  });
  await Effect.runPromise(expireCacheTags([tag]));
  expect(expired).toEqual([tag]);
});

test("reservation writes expire through the adapter only without a collector", async () => {
  const expired: WorkspaceCacheTag[] = [];
  const collected: WorkspaceCacheTag[] = [];
  registerCacheTagExpiry({
    expire: (tags) => Effect.sync(() => expired.push(...tags)),
  });
  const confirm = Effect.flatMap(DotyposService, (dotypos) =>
    dotypos.confirmReservation(DotyposReservationIdSchema.make("1"))
  ).pipe(
    Effect.ignore,
    Effect.provide(
      ReservationWriteInvalidation.pipe(
        Layer.provide(
          Layer.mock(DotyposService, {
            confirmReservation: () => Effect.die("synthetic"),
          })
        )
      )
    )
  );
  await Effect.runPromiseExit(confirm);
  await Effect.runPromiseExit(
    confirm.pipe(
      Effect.provideService(CacheInvalidation, {
        invalidate: (tags) => Effect.sync(() => collected.push(...tags)),
      })
    )
  );
  const records = workspaceCacheTag(workspaceCacheTags.reservationRecords);
  expect(expired).toEqual([records]);
  expect(collected).toEqual([records]);
});
