import { reservationInvitationsLive } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.live";
import { ReservationInvitations as Invitations } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitations.service";

export { InvitationResendRefused } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitations.service";

export class ReservationInvitations extends Invitations {
  /** The invitations over the live invitee and reservation stores. */
  static Live = reservationInvitationsLive;
}
