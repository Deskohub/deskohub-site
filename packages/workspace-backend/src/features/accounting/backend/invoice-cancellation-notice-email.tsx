import type { InvoiceEmailDeliveryAudience } from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import { Effect } from "effect";
import {
  InvoiceCancellationNoticeEmail,
  type InvoiceCancellationNoticeEmailProps,
  invoiceCancellationNoticeEmailTitle,
} from "../../../emails/invoice-cancellation-notice";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { internalWorkspaceEmailSubject } from "../../../shared/backend/email/workspace-email-recipients";
import type { CorrectiveDocument } from "../corrective-document-schema";
import type { Invoice } from "../invoice.repository";
import { getInvoiceEmailReference } from "../invoice-email-reference";

/**
 * Renders the notice that a cancelled or partially credited invoice's
 * corrective document carries to one audience: the customer in the document's
 * locale, staff in the staff locale.
 */
export const renderInvoiceCancellationNoticeEmail = (input: {
  readonly invoice: Invoice;
  readonly correctiveDocument: CorrectiveDocument;
  readonly audience: InvoiceEmailDeliveryAudience;
}) => {
  const { correctiveDocument } = input;
  const props: InvoiceCancellationNoticeEmailProps = {
    documentKind: correctiveDocument.documentKind,
    invoiceNumber: correctiveDocument.correctedInvoice.invoiceNumber,
    documentNumber: correctiveDocument.documentNumber,
    invoice: getInvoiceEmailReference(input.invoice.document),
    settlement: {
      currency: correctiveDocument.currency,
      settlement: correctiveDocument.settlement,
      total: correctiveDocument.total,
      ...(correctiveDocument.refundedAt !== undefined && {
        refundedAt: correctiveDocument.refundedAt,
      }),
    },
    recipient:
      input.audience === "customer"
        ? { audience: "customer", locale: correctiveDocument.locale }
        : { audience: "internal" },
  };
  const title = invoiceCancellationNoticeEmailTitle(props);

  return Effect.zipWith(
    renderWorkspaceEmail(<InvoiceCancellationNoticeEmail {...props} />),
    input.audience === "customer"
      ? Effect.succeed(title)
      : internalWorkspaceEmailSubject(title),
    (rendered, subject) => ({ subject, ...rendered })
  );
};
