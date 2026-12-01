import { reservationInviteesLive } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.live";
import { ReservationInvitees as Invitees } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";

export {
  type BookedOfficePeople,
  getBookedPeopleQuery,
  type ReservationInvitee,
  recordOfficeInvitees,
  sealOfficePeople,
} from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";

export class ReservationInvitees extends Invitees {
  static Default = reservationInviteesLive;
}
