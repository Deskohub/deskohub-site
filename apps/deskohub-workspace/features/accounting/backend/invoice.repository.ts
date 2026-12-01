import { PassPurchaseInvoiceDocuments } from "@deskohub/workspace-backend/features/accounting/accounting-document-factories";
import { InvoiceRepository as InvoiceRepositoryService } from "@deskohub/workspace-backend/features/accounting/invoice.repository";
import { Layer } from "effect";

export type {
  IInvoiceRepository,
  Invoice,
  InvoiceRepositoryError,
  ManualInvoiceIssuance,
  ReservationInvoice,
  UnreadableInvoice,
} from "@deskohub/workspace-backend/features/accounting/invoice.repository";

export class InvoiceRepository extends InvoiceRepositoryService {
  static override Default = InvoiceRepositoryService.Default.pipe(
    Layer.provide(PassPurchaseInvoiceDocuments.Live)
  );
}
