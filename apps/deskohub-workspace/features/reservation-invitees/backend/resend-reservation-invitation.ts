import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { WithdrawalRepository } from "@/features/withdrawal/backend/withdrawal.repository";
import { ReservationInviteeNoticeWorker } from "./reservation-invitee-notice-worker";
import { ReservationInvitees } from "./reservation-invitees.service";

export { resendAuthorizedReservationInvitation } from "@deskohub/workspace-backend/features/reservation-invitees/backend/resend-reservation-invitation";

/** What resending an invitation needs, wired to the app's storage and email. */
export const resendReservationInvitationServices = Layer.mergeAll(
  WorkspaceReservationRepository.Default.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  ),
  WorkspaceReservationService.Live,
  WorkspaceDatabaseAdvisoryLock.Default,
  ReservationInvitees.Default,
  ReservationInviteeNoticeWorker.Live,
  WithdrawalRepository.Live
);
