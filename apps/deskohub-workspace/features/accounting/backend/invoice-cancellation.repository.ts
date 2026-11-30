import { InvoiceCancellationRepository as InvoiceCancellationRepositoryService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.repository";
import { Layer } from "effect";
import { CorrectiveDocumentsLive } from "./accounting-document-factories";

export type {
  InvoiceCancellationRecording,
  InvoiceNoticeClaim,
} from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.repository";

export class InvoiceCancellationRepository extends InvoiceCancellationRepositoryService {
  static override Default = InvoiceCancellationRepositoryService.Default.pipe(
    Layer.provide(CorrectiveDocumentsLive)
  );
}
