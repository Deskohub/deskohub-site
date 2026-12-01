// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  ContactBusinessEmail,
  type ContactBusinessEmailProps,
  contactBusinessEmailSubject,
  default,
} from "@deskohub/workspace-backend/emails/contact-business";
