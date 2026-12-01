import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { ReservationInvitations as Invitations } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitations.service";
import { Layer } from "effect";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { ReservationInvitees } from "./reservation-invitees.service";

export { InvitationResendRefused } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitations.service";

export class ReservationInvitations extends Invitations {
  /** The invitations over the live invitee and reservation stores. */
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        ReservationInvitees.Default,
        WorkspaceReservationRepository.Default.pipe(
          Layer.provide(WorkspaceDatabase.Default)
        )
      )
    )
  );
}
