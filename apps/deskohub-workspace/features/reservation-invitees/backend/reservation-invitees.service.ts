import { ReservationInvitees as Invitees } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { ReservationInviteeEmailKeys } from "./reservation-invitee-email-keys.service";

export {
  type BookedOfficePeople,
  getBookedPeopleQuery,
  type ReservationInvitee,
  recordOfficeInvitees,
  sealOfficePeople,
} from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";

export class ReservationInvitees extends Invitees {
  static Default = this.Live.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        ReservationInviteeEmailKeys.Default
      )
    )
  );
}
