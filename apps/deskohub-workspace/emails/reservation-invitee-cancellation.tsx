// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  default,
  ReservationInviteeCancellationEmail,
  reservationInviteeCancellationEmailSubject,
} from "@deskohub/workspace-backend/emails/reservation-invitee-cancellation";
