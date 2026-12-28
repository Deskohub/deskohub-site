import type { InvoiceBuyer } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";
import type { CorrectiveDocumentNumber } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import type { InvoiceCancellationCause } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { RecordedInvoicePayment } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import type { AdministrationActor } from "@deskohub/workspace-domain/features/administrators/administration-source";
import { Context, Layer } from "effect";
import type { PassPurchaseAccountingSnapshot } from "./accounting-document-snapshot-schema";
import { makeCorrectiveDocument } from "./corrective-document";
import type { CorrectiveDocument } from "./corrective-document-schema";
import type {
  EntryPackInvoiceDocument,
  InvoiceDocument,
} from "./invoice-document-schema";
import { makePassPurchaseInvoiceDocument } from "./pass-purchase-invoice-document";

/**
 * Builds the localized invoice for a paid pass purchase. Its line wording
 * comes from the host's message catalog, so the host provides it.
 */
export class PassPurchaseInvoiceDocuments extends Context.Service<
  PassPurchaseInvoiceDocuments,
  {
    readonly make: (input: {
      readonly source: PassPurchaseAccountingSnapshot;
      readonly buyer: InvoiceBuyer;
      readonly paymentAttemptId: string;
      readonly invoiceNumber: InvoiceNumber;
      readonly issuedAt: Temporal.Instant;
      readonly paidAt: Temporal.Instant;
    }) => EntryPackInvoiceDocument;
  }
>()("@deskohub-workspace/accounting/PassPurchaseInvoiceDocuments") {
  /** Lines worded from the message catalog. */
  static Live = Layer.succeed(this, { make: makePassPurchaseInvoiceDocument });
}

/**
 * Builds the corrective document that cancels an issued invoice. It restates
 * the invoice's localized lines, so the host provides it.
 */
export class CorrectiveDocuments extends Context.Service<
  CorrectiveDocuments,
  {
    readonly make: (input: {
      readonly invoice: {
        readonly id: InvoiceId;
        readonly document: InvoiceDocument;
        readonly recordedPayment: RecordedInvoicePayment | null;
      };
      readonly cause: InvoiceCancellationCause;
      readonly actor: AdministrationActor;
      readonly documentNumber: CorrectiveDocumentNumber;
      readonly issuedAt: Temporal.Instant;
    }) => CorrectiveDocument;
  }
>()("@deskohub-workspace/accounting/CorrectiveDocuments") {
  /** Restates the invoice lines the customer was shown. */
  static Live = Layer.succeed(this, { make: makeCorrectiveDocument });
}
