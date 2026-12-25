import { DotyposService } from "@deskohub/dotypos";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option } from "effect";
import { CacheInvalidation } from "./cache-invalidation";
import { expireCacheTags } from "./cache-tag-expiry";

/**
 * Every reservation write marks the shared reservation snapshots stale, even
 * when the write fails, because a timed-out write may still have landed.
 * Confirming a hold keeps its seats occupied, so it expires only the
 * customer-facing reservation records, not availability. Restoring a
 * cancelled reservation occupies its seats again, so it expires both.
 * Outside a request's invalidation collector the tags go to `CacheTagExpiry`.
 */
export const ReservationWriteInvalidation = Layer.effect(
  DotyposService,
  Effect.gen(function* () {
    const dotypos = yield* DotyposService;
    const expiringTags = (...tags: readonly string[]) => {
      const validatedTags = tags.map((tag) => workspaceCacheTag(tag));
      const invalidate = Effect.serviceOption(CacheInvalidation).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => expireCacheTags(validatedTags),
            onSome: (cache) => cache.invalidate(validatedTags),
          })
        )
      );
      return <Args extends readonly unknown[], A, E, R>(
        write: (...args: Args) => Effect.Effect<A, E, R>
      ) =>
        (...args: Args) =>
          write(...args).pipe(Effect.ensuring(invalidate));
    };
    const expiringOccupancy = expiringTags(
      workspaceCacheTags.reservations,
      workspaceCacheTags.reservationRecords
    );
    const expiringRecords = expiringTags(workspaceCacheTags.reservationRecords);
    return {
      ...dotypos,
      createReservation: expiringOccupancy(dotypos.createReservation),
      updateReservation: expiringOccupancy(dotypos.updateReservation),
      cancelReservation: expiringOccupancy(dotypos.cancelReservation),
      confirmReservation: expiringRecords(dotypos.confirmReservation),
      setReservationStatusIf: (input) =>
        (input.status === "CANCELLED" ? expiringOccupancy : expiringRecords)(
          () => dotypos.setReservationStatusIf(input)
        )(),
      restoreCancelledReservation: expiringOccupancy(
        dotypos.restoreCancelledReservation
      ),
    };
  })
);
