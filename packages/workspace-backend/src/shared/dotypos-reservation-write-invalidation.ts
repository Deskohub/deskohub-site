import {
  DotyposService,
  type DotyposUncertain,
  type IDotyposService,
} from "@deskohub/dotypos";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { Effect, Layer, Option } from "effect";
import { CacheInvalidation } from "./cache-invalidation";
import { expireCacheTags } from "./cache-tag-expiry";
import { advanceOccupancyRevision } from "./occupancy-revision";

/**
 * Every Dotypos operation that can change something. Only a write can end
 * uncertain, so its error channel tells it from a read.
 */
type DotyposWrite = {
  [Operation in keyof IDotyposService]: DotyposUncertain extends Effect.Error<
    ReturnType<IDotyposService[Operation]>
  >
    ? Operation
    : never;
}[keyof IDotyposService];

/**
 * Every reservation write marks the shared reservation snapshots stale, even
 * when the write fails, because a timed-out write may still have landed.
 * Confirming a hold keeps its seats occupied, so it expires only the
 * customer-facing reservation records, not availability. Restoring a
 * cancelled reservation occupies its seats again, so it expires both.
 * `writes` names every Dotypos write, so a new one doesn't compile until it
 * says what it expires. Customer writes change no reservation.
 * An occupancy write also advances this process's occupancy revision.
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
    const expiringOccupancyTags = expiringTags(
      workspaceCacheTags.reservations,
      workspaceCacheTags.reservationRecords
    );
    const expiringOccupancy = <Args extends readonly unknown[], A, E, R>(
      write: (...args: Args) => Effect.Effect<A, E, R>
    ) =>
      expiringOccupancyTags((...args: Args) =>
        write(...args).pipe(
          Effect.ensuring(Effect.sync(advanceOccupancyRevision))
        )
      );
    const expiringRecords = expiringTags(workspaceCacheTags.reservationRecords);
    const cancelIfMatches = expiringOccupancy(
      dotypos.setReservationStatusIfMatches
    );
    const confirmIfMatches = expiringRecords(
      dotypos.setReservationStatusIfMatches
    );
    const cancelIf = expiringOccupancy(dotypos.setReservationStatusIf);
    const confirmIf = expiringRecords(dotypos.setReservationStatusIf);
    const writes: Pick<IDotyposService, DotyposWrite> = {
      createReservation: expiringOccupancy(dotypos.createReservation),
      updateReservation: expiringOccupancy(dotypos.updateReservation),
      cancelReservation: expiringOccupancy(dotypos.cancelReservation),
      confirmReservation: expiringRecords(dotypos.confirmReservation),
      setReservationStatusIfMatches: (input) =>
        input.status === "CANCELLED"
          ? cancelIfMatches(input)
          : confirmIfMatches(input),
      reassignReservationCustomerIfMatches: expiringRecords(
        dotypos.reassignReservationCustomerIfMatches
      ),
      setReservationStatusIf: (input) =>
        input.status === "CANCELLED" ? cancelIf(input) : confirmIf(input),
      restoreCancelledReservation: expiringOccupancy(
        dotypos.restoreCancelledReservation
      ),
      createCustomer: dotypos.createCustomer,
      findOrCreateCustomer: dotypos.findOrCreateCustomer,
      patchCustomer: dotypos.patchCustomer,
      setCustomerDiscountGroup: dotypos.setCustomerDiscountGroup,
      updateCustomerBillingDetails: dotypos.updateCustomerBillingDetails,
      updateCustomerDetails: dotypos.updateCustomerDetails,
      updateCustomerProfile: dotypos.updateCustomerProfile,
      expireCustomer: dotypos.expireCustomer,
      reactivateCustomer: dotypos.reactivateCustomer,
    };
    return { ...dotypos, ...writes };
  })
);
