// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  CustomerReservationEmail,
  type CustomerReservationEmailProps,
  customerReservationEmailSubject,
  default,
} from "@deskohub/workspace-backend/emails/customer-reservation";
