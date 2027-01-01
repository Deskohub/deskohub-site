import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { StandaloneFeatureFlagSourcesLayer } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import { SeatingMapReleaseGate } from "@deskohub/workspace-backend/features/reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.service";
import { ReservationInvitations } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitations.service";
import { ReservationInviteeEmailKeys } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-email-keys.service";
import { ReservationInviteeNoticeTransport } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-notice-transport";
import { ReservationInviteeNoticeWorker } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-notice-worker";
import { ReservationInvitees } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";
import { WithdrawalRepository } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";
import { WorkspaceServerAnalyticsLayer } from "@deskohub/workspace-backend/shared/backend/analytics/workspace-server-analytics";
import { WorkspaceDotyposLayer } from "@deskohub/workspace-backend/shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "@deskohub/workspace-backend/shared/backend/config/email.config";
import { SealedStateKeys } from "@deskohub/workspace-backend/shared/sealed-state-keys.service";
import { Effect, Layer } from "effect";
import { defineSweep, schedulerCronRoute } from "./worker-routes";

const InviteesLive = ReservationInvitees.Live.pipe(
  Layer.provide(ReservationInviteeEmailKeys.Live),
  Layer.provide(SealedStateKeys.Default),
  Layer.provide(WorkspaceDatabase.Default)
);

const ReservationsLive = WorkspaceReservationRepository.Live;

const EmailLive = WorkspaceEmailLayer.pipe(
  Layer.provideMerge(WorkspaceServerAnalyticsLayer)
);

/**
 * The notice worker over the deployment's database, Resend and Dotypos, with
 * the seating-map gate read from the standalone flag sources.
 */
const NoticeWorkerLive = ReservationInviteeNoticeWorker.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceDatabase.Default,
      WorkspaceDatabaseAdvisoryLock.Default,
      ReservationsLive,
      InviteesLive,
      ReservationInvitations.Default.pipe(
        Layer.provide(Layer.mergeAll(InviteesLive, ReservationsLive, EmailLive))
      ),
      ReservationInviteeNoticeTransport.Live.pipe(Layer.provide(EmailLive)),
      SealedStateKeys.Default,
      WorkspaceReservationService.Default.pipe(
        Layer.provide(ReservationsLive),
        Layer.provide(WorkspaceDotyposLayer),
        Layer.provide(
          SeatingMapReleaseGate.Live.pipe(
            Layer.provide(StandaloneFeatureFlagSourcesLayer)
          )
        )
      ),
      WithdrawalRepository.Default.pipe(
        Layer.provide(WorkspaceDatabase.Default)
      )
    )
  )
);

/**
 * How many notices a run selects, not how many it promises to send: the worker
 * stops at its own deadline and leaves the rest due. A confirmed booking's
 * guests are invited only from here, so a small limit would make a large group
 * wait for later runs.
 */
const inviteeNoticeBatchLimit = 240;

/**
 * Drains due invitee notices, invoked by the
 * `workspace-reservation-invitee-notices` Cloud Scheduler job. The worker
 * layer, and with it the Resend, Dotypos and PostHog config, is built per run.
 */
export const reservationInviteeNoticesSweep = (
  worker: Layer.Layer<
    ReservationInviteeNoticeWorker,
    unknown
  > = NoticeWorkerLive
) =>
  defineSweep({
    path: "/api/cron/workspace/reservation-invitee-notices",
    failureMessage: "Reservation invitee notices could not be processed",
    input: () => ({
      now: Temporal.Now.instant(),
      limit: inviteeNoticeBatchLimit,
    }),
    run: (input) =>
      Effect.flatMap(ReservationInviteeNoticeWorker, (service) =>
        service.drain(input)
      ).pipe(Effect.provide(worker)),
  });

export const reservationInviteeNoticesRoute = (
  ...args: Parameters<typeof reservationInviteeNoticesSweep>
) => schedulerCronRoute(reservationInviteeNoticesSweep(...args));
