import { invoiceCancellationNoticesLayer } from "@deskohub/workspace-backend/features/accounting/backend/invoice-cancellation-notice-delivery";
import { InvoiceCancellationNotices as Notices } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation-notices";
import { Layer } from "effect";
import { invoiceEmailDependencies } from "./invoice-email-dependencies";

export type { IInvoiceCancellationNotices } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation-notices";

export class InvoiceCancellationNotices extends Notices {
  static Default = invoiceCancellationNoticesLayer;
  static Live = this.Default.pipe(Layer.provide(invoiceEmailDependencies()));
}
