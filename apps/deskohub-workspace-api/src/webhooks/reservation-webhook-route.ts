import { isMatchingSecret } from "@deskohub/secret-comparison";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { reconcileReservationAccess } from "@deskohub/workspace-backend/features/reservation-access/backend/reconcile-reservation-access";
import { ReservationAccessRepository } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.repository";
import { ReservationAccessService } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-access.service";
import { decodeReservationWebhookIds } from "@deskohub/workspace-backend/features/reservation-access/backend/reservation-webhook-payload";
import { WorkspaceDotyposLayer } from "@deskohub/workspace-backend/shared/backend/config/dotypos.config";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import { WorkerReservationFulfillmentLive } from "@deskohub/workspace-backend/workers/reservation-fulfillment-live";
import {
  Config,
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
} from "effect";
import { HttpServerResponse } from "effect/http";
import { publicRoute, webhookResponseHeaders } from "./webhook-route";

type Reconciliation = ReturnType<typeof reconcileReservationAccess>;
type DotyposReservationId = Parameters<typeof reconcileReservationAccess>[0];

/**
 * Reconciles one Dotypos reservation's access grant against its booking,
 * with the database, Dotypos, Igloohome and fulfillment already provided.
 */
export class ReservationAccessReconciler extends Context.Service<
  ReservationAccessReconciler,
  {
    readonly reconcile: (
      id: DotyposReservationId,
      now: Temporal.Instant
    ) => Effect.Effect<void, Effect.Error<Reconciliation>>;
  }
>()("deskohub-workspace-api/webhooks/ReservationAccessReconciler") {
  /**
   * The deployment's services, as the Next route provides them. Fulfillment
   * queues the website's cache refresh for each Dotypos reservation write.
   * Each config is read when a request builds the layer, never at startup.
   */
  static Live = Layer.effect(
    this,
    Effect.map(Effect.context<Effect.Services<Reconciliation>>(), (services) =>
      ReservationAccessReconciler.of({
        reconcile: (id, now) =>
          reconcileReservationAccess(id, now).pipe(Effect.provide(services)),
      })
    )
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationAccessService.LiveOverDatabase,
        ReservationAccessRepository.WithSecureRandom,
        WorkspaceDotyposLayer,
        WorkerReservationFulfillmentLive
      ).pipe(
        Layer.provideMerge(
          Layer.merge(WorkspaceDatabase.Default, WorkerCacheInvalidation)
        )
      )
    )
  );
}

const configuredSecret = Config.option(
  Config.Redacted("DOTYPOS_RESERVATION_WEBHOOK_SECRET")
);

const respond = (status: 202 | 400 | 401) =>
  HttpServerResponse.empty({ status, headers: webhookResponseHeaders });

/**
 * Reconciles every id inside the request: Cloud Run throttles CPU once the
 * response is sent. One id's failure is logged and does not stop the others.
 */
const reconcileEach = (ids: ReadonlySet<DotyposReservationId>) =>
  Effect.flatMap(ReservationAccessReconciler, ({ reconcile }) =>
    Effect.forEach(
      ids,
      (id) =>
        reconcile(id, Temporal.Now.instant()).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Dotypos reservation access reconciliation failed",
              { reason: cause._tag }
            )
          )
        ),
      { concurrency: 3, discard: true }
    )
  );

/**
 * `POST /webhooks/reservation`: Dotypos reports changed reservations. The
 * caller proves itself with the configured `?secret=`; without one configured
 * every delivery is refused. A valid id list answers 202 once each id's access
 * grant is reconciled.
 */
export const reservationWebhookRoutes = (
  reconciler: Layer.Layer<
    ReservationAccessReconciler,
    unknown
  > = ReservationAccessReconciler.Live
) =>
  Layer.unwrap(
    Effect.map(ConfigProvider.ConfigProvider, (configProvider) =>
      publicRoute({
        method: "POST",
        path: "/webhooks/reservation",
        operation: "dotyposReservationWebhook",
        failureMessage: "Failed to process reservation webhook",
        handle: (request) =>
          handleDelivery(request, reconciler).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, configProvider)
          ),
      })
    )
  );

const handleDelivery = Effect.fnUntraced(function* (
  request: Request,
  reconciler: Layer.Layer<ReservationAccessReconciler, unknown>
) {
  const secret = yield* configuredSecret;
  const provided = new URL(request.url).searchParams.get("secret");
  if (
    Option.isNone(secret) ||
    !provided ||
    !isMatchingSecret(provided, Redacted.value(secret.value))
  ) {
    return respond(401);
  }

  const body = yield* Effect.tryPromise(() => request.text());
  const ids = decodeReservationWebhookIds(body);
  if (Result.isFailure(ids)) return respond(400);

  yield* reconcileEach(ids.success).pipe(Effect.provide(reconciler));
  return respond(202);
});
