import { Effect, Layer } from "effect";
import { CheckoutAnalyticsOverServices } from "../features/checkout/backend/analytics/checkout-analytics-live";
import { ReservationHoldCleanupService } from "../features/checkout/backend/holds/reservation-hold-cleanup.service";
import { UnpaidHoldRelease } from "../features/checkout/backend/holds/unpaid-hold-release.service";
import { paymentRecords } from "../features/checkout/checkout-payment-runtime";
import { CacheInvalidation } from "../shared/cache-invalidation";

// Dotypos writes look up invalidation when the operation runs. Retain the
// worker's publisher even when a caller invokes the built service later.
const bindCacheInvalidation = Layer.effect(
  ReservationHoldCleanupService,
  Effect.gen(function* () {
    const cleanup = yield* ReservationHoldCleanupService;
    const cacheInvalidation = yield* CacheInvalidation;
    return ReservationHoldCleanupService.of({
      cancelOrderHold: (input) =>
        cleanup
          .cancelOrderHold(input)
          .pipe(Effect.provideService(CacheInvalidation, cacheInvalidation)),
      sweepExpiredHolds: (input) =>
        cleanup
          .sweepExpiredHolds(input)
          .pipe(Effect.provideService(CacheInvalidation, cacheInvalidation)),
    });
  })
);

/**
 * Hold cleanup and its unpaid-hold release, binding `CacheInvalidation`
 * around each operation so Dotypos writes use the worker's invalidation
 * even when a caller invokes the built service outside the layer's context.
 */
export const reservationHoldCleanupCore = bindCacheInvalidation.pipe(
  Layer.provide(ReservationHoldCleanupService.Default),
  Layer.provide(UnpaidHoldRelease.Default)
);

/**
 * Hold cleanup over the host's database, advisory lock, Dotypos, analytics,
 * cache invalidation and payment finalizer, isolated per host even when two
 * hosts share a layer memo map.
 */
export const ReservationHoldCleanupOverServices = Layer.fresh(
  reservationHoldCleanupCore.pipe(
    Layer.provide(Layer.merge(paymentRecords, CheckoutAnalyticsOverServices))
  )
);
