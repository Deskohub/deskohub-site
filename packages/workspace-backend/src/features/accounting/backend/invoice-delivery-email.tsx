import type { InvoiceEmailDeliveryAudience } from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import { sumDecimalAmounts } from "@deskohub/workspace-domain/features/accounting/partial-refund-credit-note-policy";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { formatPlainDate } from "@deskohub/workspace-domain/shared/utils/date-time-format";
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
import {
  formatInvoiceTotal,
  getInvoiceEffectiveTotal,
  getInvoiceSettlement,
  InvoiceSettlement,
} from "../invoice-settlement";

/** Renders the email that carries an issued invoice to one audience. */
export const renderInvoiceDeliveryEmail = (input: {
  readonly invoice: Invoice;
  readonly audience: InvoiceEmailDeliveryAudience;
}) => {
  const { document, recordedPayment } = input.invoice;
  const partialCredits = input.invoice.partialCredits ?? [];
  const reference = getInvoiceEmailReference(document);
  const settlement = getInvoiceSettlement(
    document,
    recordedPayment,
    partialCredits
  );
  const emailLocale =
    input.audience === "customer" ? document.locale : staffLocale;
  const remainingTotal = getInvoiceEffectiveTotal(document, partialCredits);
  const creditSummary =
    partialCredits.length > 0
      ? {
          creditNoteNumbers: partialCredits.map(
            (credit) => credit.documentNumber
          ),
          creditedAmount: formatInvoiceTotal(
            {
              amount: sumDecimalAmounts(
                partialCredits.map((credit) => credit.creditedAmount)
              ),
              currency: remainingTotal.currency,
            },
            emailLocale
          ),
          remainingAmount: formatInvoiceTotal(remainingTotal, emailLocale),
          paid: InvoiceSettlement.$is("Paid")(settlement),
        }
      : undefined;
  const paymentRequest =
    input.audience === "customer" &&
    InvoiceSettlement.$is("PaymentRequested")(settlement)
      ? settlement
      : undefined;
  const props: InvoiceDeliveryEmailProps = {
    invoiceNumber: input.invoice.invoiceNumber,
    invoice:
      reference.source === "manual"
        ? {
            ...reference,
            requestsPayment:
              InvoiceSettlement.$is("PaymentRequested")(settlement),
            ...(paymentRequest && {
              paymentDetails: {
                amountDue: formatInvoiceTotal(remainingTotal, emailLocale),
                dueDate: formatPlainDate({
                  date: Temporal.PlainDate.from(paymentRequest.dueDate),
                  locale: emailLocale,
                }),
                variableSymbol: paymentRequest.variableSymbol,
              },
            }),
          }
        : reference,
    ...(creditSummary && { creditSummary }),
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
