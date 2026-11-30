import { InvoiceCancellationService as InvoiceCancellationServiceTag } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AccountingStorage } from "./accounting-storage";
import { InvoiceCancellationNotices } from "./invoice-cancellation-notices";
import { InvoiceEmailDeliveryRepository } from "./invoice-email-delivery.repository";

export type {
  InvoiceCancellationOutcome,
  InvoiceCancellationPlan,
  ReservationInvoiceRecording,
} from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";

export class InvoiceCancellationService extends InvoiceCancellationServiceTag {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        AccountingStorage.Live,
        InvoiceEmailDeliveryRepository.Live,
        InvoiceCancellationNotices.Live
      )
    )
  );
}
