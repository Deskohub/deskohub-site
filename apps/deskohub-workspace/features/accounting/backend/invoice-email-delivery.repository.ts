import { invoiceEmailDeliveryRepositoryLive } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.live";
import { InvoiceEmailDeliveryRepository as InvoiceEmailDeliveryRepositoryService } from "@deskohub/workspace-backend/features/accounting/invoice-email-delivery.repository";

export type { IInvoiceEmailDeliveryRepository } from "@deskohub/workspace-backend/features/accounting/invoice-email-delivery.repository";

export class InvoiceEmailDeliveryRepository extends InvoiceEmailDeliveryRepositoryService {
  static Live = invoiceEmailDeliveryRepositoryLive;
}
