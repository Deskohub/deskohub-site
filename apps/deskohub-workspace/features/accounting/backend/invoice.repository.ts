import { InvoiceRepository as InvoiceRepositoryService } from "@deskohub/workspace-backend/features/accounting/invoice.repository";
import { Layer } from "effect";
import { PassPurchaseInvoiceDocumentsLive } from "./accounting-document-factories";

export type {
  IInvoiceRepository,
  Invoice,
  InvoiceMetadata,
  InvoiceRepositoryError,
  ManualInvoiceIssuance,
  ReservationInvoice,
  UnreadableInvoice,
} from "@deskohub/workspace-backend/features/accounting/invoice.repository";

export class InvoiceRepository extends InvoiceRepositoryService {
  static override Default = InvoiceRepositoryService.Default.pipe(
    Layer.provide(PassPurchaseInvoiceDocumentsLive)
  );
}
