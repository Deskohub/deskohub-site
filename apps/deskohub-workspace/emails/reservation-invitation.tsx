// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  default,
  ReservationInvitationEmail,
  reservationInvitationEmailSubject,
} from "@deskohub/workspace-backend/emails/reservation-invitation";
