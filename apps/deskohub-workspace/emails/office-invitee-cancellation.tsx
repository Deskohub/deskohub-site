// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  default,
  OfficeInviteeCancellationEmail,
  officeInviteeCancellationEmailSubject,
} from "@deskohub/workspace-backend/emails/office-invitee-cancellation";
