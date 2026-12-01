// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  ContactConfirmationEmail,
  type ContactConfirmationEmailProps,
  contactConfirmationEmailSubject,
  default,
} from "@deskohub/workspace-backend/emails/contact-confirmation";
