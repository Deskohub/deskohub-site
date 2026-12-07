import { CorrectiveDocuments } from "@deskohub/workspace-backend/features/accounting/accounting-document-factories";
import { InvoiceCancellationRepository as InvoiceCancellationRepositoryService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.repository";
import { Layer } from "effect";

export type { InvoiceNoticeClaim } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.repository";

export class InvoiceCancellationRepository extends InvoiceCancellationRepositoryService {
  static override Default = InvoiceCancellationRepositoryService.Default.pipe(
    Layer.provide(CorrectiveDocuments.Live)
  );
}
