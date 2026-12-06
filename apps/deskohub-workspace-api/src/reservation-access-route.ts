import { reconcileReservationAccess } from "@deskohub/workspace-backend/features/reservation-access/backend/reconcile-reservation-access";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import { WorkerReservationAccessReconciliationLive } from "@deskohub/workspace-backend/workers/reservation-fulfillment-live";
import { Effect, Layer } from "effect";
import { schedulerCronRoute } from "./worker-routes";

const dependencies = Layer.merge(
  WorkerReservationAccessReconciliationLive,
  WorkerCacheInvalidation
);

export const ReservationAccessRoute = schedulerCronRoute({
  path: "/api/cron/workspace/reservation-access",
  failureMessage: "Reservation access could not be reconciled",
  input: () => Temporal.Now.instant(),
  run: (now) =>
    reconcileReservationAccess(now).pipe(Effect.provide(dependencies)),
});
