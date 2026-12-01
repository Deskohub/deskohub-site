import { ReservationInvitees as Invitees } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";

export {
  type BookedOfficePeople,
  getBookedPeopleQuery,
  type ReservationInvitee,
  recordOfficeInvitees,
  sealOfficePeople,
} from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";

export class ReservationInvitees extends Invitees {
  /** The invitees over the deployment's database and keys. */
  static Default = Invitees.Live;
}
