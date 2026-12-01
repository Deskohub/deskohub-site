import { invoiceCancellationNoticesLive } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.live";
import { invoiceCancellationNoticesLayer } from "@deskohub/workspace-backend/features/accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceCancellationNotices as Notices } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation-notices";

export type { IInvoiceCancellationNotices } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation-notices";

export class InvoiceCancellationNotices extends Notices {
  static Default = invoiceCancellationNoticesLayer;
  static Live = invoiceCancellationNoticesLive;
}
