// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  default,
  ReservationNotificationEmail,
  type ReservationNotificationEmailProps,
  reservationNotificationEmailSubject,
} from "@deskohub/workspace-backend/emails/reservation-notification";
