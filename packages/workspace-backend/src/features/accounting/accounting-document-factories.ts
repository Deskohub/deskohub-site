import type { InvoiceBuyer } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";
import type { InvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import { Context, Layer } from "effect";
import type { PassPurchaseAccountingSnapshot } from "./accounting-document-snapshot-schema";
import {
  type MakeCorrectiveDocumentInput,
  makeCorrectiveDocument,
} from "./corrective-document";
import type { CorrectiveDocument } from "./corrective-document-schema";
import type { EntryPackInvoiceDocument } from "./invoice-document-schema";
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
 * Builds the corrective document that cancels or partially credits an issued
 * invoice. It restates the invoice's localized lines, so the host provides it.
 */
export class CorrectiveDocuments extends Context.Service<
  CorrectiveDocuments,
  {
    readonly make: (input: MakeCorrectiveDocumentInput) => CorrectiveDocument;
  }
>()("@deskohub-workspace/accounting/CorrectiveDocuments") {
  /** Restates the invoice lines the customer was shown. */
  static Live = Layer.succeed(this, { make: makeCorrectiveDocument });
}
