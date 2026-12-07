import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { CustomerAccountSections } from "@deskohub/workspace-backend/features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { CustomerDotyposAdapter } from "@deskohub/workspace-backend/features/account/backend/customer-dotypos-adapter.service";
import { ReservationInviteeEmailKeys } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInviteeRetention } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-retention.service";
import { ReservationInvitees } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";
import { SealedStateKeys } from "@deskohub/workspace-backend/shared/sealed-state-keys.service";
import { Effect, Layer } from "effect";
import { schedulerCronRoute } from "./worker-routes";

/**
 * Retention over the deployment's database and Dotypos. A cron has no
 * browser session; retention rechecks only that each account is active.
 */
const RetentionLive = ReservationInviteeRetention.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      ReservationInvitees.Live.pipe(
        Layer.provide(ReservationInviteeEmailKeys.Live),
        Layer.provide(SealedStateKeys.Default)
      ),
      CustomerDotyposAdapter.Live,
      CustomerAccountSections.ForProvidedAuthentication.pipe(
        Layer.provide(CustomerAuthentication.NoSession)
      )
    )
  ),
  Layer.provide(WorkspaceDatabase.Default)
);

const inviteeRetentionBatchLimit = 25;

/**
 * The hourly invitee-address purge, invoked by the
 * `workspace-reservation-invitees` Cloud Scheduler job. The retention layer,
 * and with it the Dotypos and sealed-state config, is built per run.
 */
export const reservationInviteeRetentionRoute = (
  retention: Layer.Layer<ReservationInviteeRetention, unknown> = RetentionLive
) =>
  schedulerCronRoute({
    path: "/api/cron/workspace/reservation-invitees",
    failureMessage: "Reservation invitee retention cleanup failed",
    input: () => ({
      now: Temporal.Now.instant(),
      limit: inviteeRetentionBatchLimit,
    }),
    run: (input) =>
      Effect.flatMap(ReservationInviteeRetention, (service) =>
        service.purgeDue(input)
      ).pipe(Effect.provide(retention)),
  });
