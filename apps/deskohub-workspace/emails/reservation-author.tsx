// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  default,
  ReservationAuthorEmail,
  type ReservationAuthorEmailProps,
  reservationAuthorEmailSubject,
} from "@deskohub/workspace-backend/emails/reservation-author";
