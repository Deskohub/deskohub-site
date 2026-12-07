import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { Layer } from "effect";
import { resendReservationInvitationServices } from "./resend-reservation-invitation";
import { ReservationInviteeEmailKeys } from "./reservation-invitee-email-keys.service";

export {
  addAuthorizedReservationInvitees,
  InvitationAddRefused,
} from "@deskohub/workspace-backend/features/reservation-invitees/backend/add-reservation-invitees";

/** What adding invitees needs, wired to the app's storage and email. */
export const addReservationInviteesServices = Layer.mergeAll(
  resendReservationInvitationServices,
  WorkspaceDatabase.Default,
  ReservationInviteeEmailKeys.Default
);
