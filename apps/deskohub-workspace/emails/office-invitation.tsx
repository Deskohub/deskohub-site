// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  default,
  OfficeInvitationEmail,
  officeInvitationEmailSubject,
} from "@deskohub/workspace-backend/emails/office-invitation";
