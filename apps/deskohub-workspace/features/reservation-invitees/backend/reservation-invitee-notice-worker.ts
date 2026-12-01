import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { ReservationInviteeNoticeTransport } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-notice-transport";
import { ReservationInviteeNoticeWorker as Worker } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitee-notice-worker";
import { SealedStateKeys } from "@deskohub/workspace-backend/shared/sealed-state-keys.service";
import { Layer } from "effect";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { WorkspaceServerAnalyticsLayer } from "@/shared/backend/analytics/server-analytics.service";
import { WorkspaceEmailLayer } from "@/shared/backend/config/email.config";
import { ReservationInvitations } from "./reservation-invitations.service";
import { ReservationInvitees } from "./reservation-invitees.service";

export class ReservationInviteeNoticeWorker extends Worker {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        WorkspaceDatabaseAdvisoryLock.Default,
        WorkspaceReservationRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        ),
        ReservationInvitees.Default,
        ReservationInvitations.Live.pipe(Layer.provide(WorkspaceEmailLayer)),
        ReservationInviteeNoticeTransport.Live.pipe(
          Layer.provide(WorkspaceServerAnalyticsLayer)
        ),
        SealedStateKeys.Default,
        WorkspaceReservationService.Live,
        WithdrawalRepository.Live
      )
    )
  );
}
