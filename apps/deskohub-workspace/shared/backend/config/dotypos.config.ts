import {
  DotyposRuntimeConfig,
  DotyposRuntimeConfigSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { workspaceCacheTag } from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option, Schema } from "effect";
import { env } from "@/env";
import { expireCacheTag } from "@/shared/backend/cache-invalidation";
import { shareAcrossRequests } from "@/shared/backend/share-across-requests";
import {
  availabilityTags,
  reservationRecordTags,
} from "@/shared/utils/cache-tags";

export const WorkspaceDotyposRuntimeConfigLayer = Layer.effect(
  DotyposRuntimeConfig,
  Schema.decodeUnknownEffect(DotyposRuntimeConfigSchema)({
    clientId: env.DOTYPOS_CLIENT_ID,
    clientSecret: env.DOTYPOS_CLIENT_SECRET,
    refreshToken: env.DOTYPOS_REFRESH_TOKEN,
    cloudId: env.DOTYPOS_CLOUD_ID,
    branchId: env.DOTYPOS_BRANCH_ID,
    employeeId: env.DOTYPOS_EMPLOYEE_ID,
    apiUrl: env.DOTYPOS_API_URL,
    apiTimeout: env.DOTYPOS_API_TIMEOUT,
    reservationTableIds: [],
  })
);

/**
 * Every reservation write marks the shared reservation snapshots stale, even
 * when the write fails, because a timed-out write may still have landed.
 * Confirming a hold keeps its seats occupied, so it expires only the
 * customer-facing reservation records, not availability. Restoring a
 * cancelled reservation occupies its seats again, so it expires both.
 */
export const ReservationWritesExpireSharedReads = Layer.effect(
  DotyposService,
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    const expiringOccupancy = expiringTags(
      availabilityTags.reservations,
      reservationRecordTags.records
    );
    const expiringRecords = expiringTags(reservationRecordTags.records);
    return {
      ...dotypos,
      createReservation: expiringOccupancy(dotypos.createReservation),
      updateReservation: expiringOccupancy(dotypos.updateReservation),
      cancelReservation: expiringOccupancy(dotypos.cancelReservation),
      confirmReservation: expiringRecords(dotypos.confirmReservation),
      restoreCancelledReservation: expiringOccupancy(
        dotypos.restoreCancelledReservation
      ),
    };
  })
);

/** One Dotypos adapter, and its token cache, for the whole process. */
export const WorkspaceDotyposLayer = shareAcrossRequests(
  ReservationWritesExpireSharedReads.pipe(
    Layer.provide(DotyposService.Live),
    Layer.provide(WorkspaceDotyposRuntimeConfigLayer)
  )
);

function expiringTags(...tags: readonly string[]) {
  const validatedTags = tags.map((tag) => workspaceCacheTag(tag));
  const invalidate = Effect.serviceOption(CacheInvalidation).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.forEach(tags, expireCacheTag, { discard: true }),
        onSome: (cache) => cache.invalidate(validatedTags),
      })
    )
  );
  return <Args extends readonly unknown[], A, E, R>(
    write: (...args: Args) => Effect.Effect<A, E, R>
  ) =>
    (...args: Args) =>
      write(...args).pipe(Effect.ensuring(invalidate));
}
