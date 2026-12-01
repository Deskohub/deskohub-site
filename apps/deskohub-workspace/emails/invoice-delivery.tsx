// The react-email preview server runs on Node, which has no Temporal.
import "@/shared/polyfills/temporal";

export {
  default,
  InvoiceDeliveryEmail,
  type InvoiceDeliveryEmailProps,
  invoiceDeliveryEmailTitle,
} from "@deskohub/workspace-backend/emails/invoice-delivery";
