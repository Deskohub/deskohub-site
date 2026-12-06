import { reconcileReservationAccess } from "@deskohub/workspace-backend/features/reservation-access/backend/reconcile-reservation-access";
import { ReservationAccessRepository } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.service";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReservationFulfillment } from "@/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { reservationInvalidationTags } from "@/shared/backend/queue/frontend-invalidation-client";
import { defineWorkspaceCron } from "@/shared/backend/service-route";

export const maxDuration = 300;

const dependencies = Layer.mergeAll(
  ReservationAccessService.LiveOverDatabase,
  ReservationAccessRepository.WithSecureRandom,
  WorkspaceDotyposLayer,
  ReservationFulfillment.Live
).pipe(Layer.provideMerge(WorkspaceDatabase.Default));

export const GET = defineWorkspaceCron({
  operation: "reservationAccessReconciliationCron",
  replayInvalidationTags: reservationInvalidationTags,
  failureMessage: "Reservation access could not be reconciled",
  input: () => Temporal.Now.instant(),
  run: (now) =>
    reconcileReservationAccess(now).pipe(Effect.provide(dependencies)),
});
