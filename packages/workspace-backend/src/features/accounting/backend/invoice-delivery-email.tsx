import type { InvoiceEmailDeliveryAudience } from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import { Effect } from "effect";
import {
  InvoiceDeliveryEmail,
  type InvoiceDeliveryEmailProps,
  invoiceDeliveryEmailTitle,
} from "../../../emails/invoice-delivery";
import { renderWorkspaceEmail } from "../../../shared/backend/email/render-react-email";
import { internalWorkspaceEmailSubject } from "../../../shared/backend/email/workspace-email-recipients";
import type { Invoice } from "../invoice.repository";
import { getInvoiceEmailReference } from "../invoice-email-reference";
import { getInvoiceSettlement, InvoiceSettlement } from "../invoice-settlement";

/** Renders the email that carries an issued invoice to one audience. */
export const renderInvoiceDeliveryEmail = (input: {
  readonly invoice: Invoice;
  readonly audience: InvoiceEmailDeliveryAudience;
}) => {
  const { document, recordedPayment } = input.invoice;
  const reference = getInvoiceEmailReference(document);
  const props: InvoiceDeliveryEmailProps = {
    invoiceNumber: input.invoice.invoiceNumber,
    invoice:
      reference.source === "manual"
        ? {
            ...reference,
            requestsPayment: InvoiceSettlement.$is("PaymentRequested")(
              getInvoiceSettlement(document, recordedPayment)
            ),
          }
        : reference,
    recipient:
      input.audience === "customer"
        ? { audience: "customer", locale: document.locale }
        : { audience: "internal" },
  };
  const title = invoiceDeliveryEmailTitle(props);

  return Effect.zipWith(
    renderWorkspaceEmail(<InvoiceDeliveryEmail {...props} />),
    input.audience === "customer"
      ? Effect.succeed(title)
      : internalWorkspaceEmailSubject(title),
    (rendered, subject) => ({ subject, ...rendered })
  );
};
