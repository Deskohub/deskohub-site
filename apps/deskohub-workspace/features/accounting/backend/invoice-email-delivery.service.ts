import { invoiceEmailDeliveryServiceLive } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.live";
import { InvoiceEmailDeliveryService as DeliveryService } from "@deskohub/workspace-backend/features/accounting/backend/invoice-email-delivery.service";

export {
  InvoiceEmailDeliveryError,
  type InvoiceEmailDeliveryResult,
} from "@deskohub/workspace-backend/features/accounting/backend/invoice-email-delivery.service";

export class InvoiceEmailDeliveryService extends DeliveryService {
  static Live = invoiceEmailDeliveryServiceLive;
}
