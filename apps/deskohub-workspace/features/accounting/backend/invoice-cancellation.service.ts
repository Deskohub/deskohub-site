import { invoiceCancellationServiceLive } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.live";
import { InvoiceCancellationService as InvoiceCancellationServiceTag } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";

export class InvoiceCancellationService extends InvoiceCancellationServiceTag {
  static Live = invoiceCancellationServiceLive;
}
