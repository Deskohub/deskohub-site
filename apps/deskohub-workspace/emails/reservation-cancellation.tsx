// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  default,
  ReservationCancellationEmail,
  type ReservationCancellationEmailProps,
  reservationCancellationEmailSubject,
} from "@deskohub/workspace-backend/emails/reservation-cancellation";
