import { InvoiceEmailDeliveryRepository as InvoiceEmailDeliveryRepositoryService } from "@deskohub/workspace-backend/features/accounting/invoice-email-delivery.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export {
  type CustomerInvoiceDelivery,
  type IInvoiceEmailDeliveryRepository,
  noInvoiceDeliveries,
} from "@deskohub/workspace-backend/features/accounting/invoice-email-delivery.repository";

export class InvoiceEmailDeliveryRepository extends InvoiceEmailDeliveryRepositoryService {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
