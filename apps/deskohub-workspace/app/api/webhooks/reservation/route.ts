import type { DotyposReservationId } from "@deskohub/dotypos";
import { reconcileReservationAccess } from "@deskohub/workspace-backend/features/reservation-access/backend/reconcile-reservation-access";
import { Effect, Layer } from "effect";
import { after } from "next/server";
import { WorkspaceDatabase } from "@/db/database.service";
import { env } from "@/env";
import { ReservationFulfillment } from "@/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { ReservationAccessRepository } from "@/features/reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "@/features/reservation-access/backend/reservation-access.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { defineWorkspaceTask } from "@/shared/backend/workspace-effect";
import { createReservationWebhook } from "./handler";

export const maxDuration = 300;

const dependencies = Layer.mergeAll(
  ReservationAccessService.LiveOverDatabase,
  ReservationAccessRepository.WithSecureRandom,
  WorkspaceDotyposLayer,
  ReservationFulfillment.Live
).pipe(Layer.provideMerge(WorkspaceDatabase.Default));

const reconcile = defineWorkspaceTask(
  "dotyposReservationWebhook",
  (ids: ReadonlySet<DotyposReservationId>) =>
    Effect.forEach(
      ids,
      (id) =>
        reconcileReservationAccess(id, Temporal.Now.instant()).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Dotypos reservation access reconciliation failed",
              {
                reason: cause._tag,
              }
            )
          )
        ),
      { concurrency: 3, discard: true }
    ).pipe(Effect.provide(dependencies))
);

export const POST = createReservationWebhook(
  env.DOTYPOS_RESERVATION_WEBHOOK_SECRET,
  (ids) => after(() => reconcile(ids))
);
