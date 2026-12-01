// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  default,
  InvoiceCancellationNoticeEmail,
  type InvoiceCancellationNoticeEmailProps,
  invoiceCancellationNoticeEmailTitle,
} from "@deskohub/workspace-backend/emails/invoice-cancellation-notice";
