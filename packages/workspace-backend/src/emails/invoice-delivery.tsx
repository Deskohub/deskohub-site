import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { Match } from "effect";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
} from "./_components/workspace-email-content";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { invoiceDeliveryPreviewProps } from "./_fixtures/preview-props";

export type InvoiceDeliveryEmailCreditSummary = {
  readonly creditNoteNumbers: readonly string[];
  readonly creditedAmount: string;
  readonly remainingAmount: string;
  readonly paid: boolean;
};

export type InvoiceDeliveryEmailProps = {
  readonly invoiceNumber: string;
  readonly invoice:
    | { readonly source: "reservation"; readonly orderId: string }
    | { readonly source: "pass-purchase"; readonly orderId: string }
    | { readonly source: "manual"; readonly requestsPayment: boolean };
  /** Present when partial credit notes reduce the issued invoice total. */
  readonly creditSummary?: InvoiceDeliveryEmailCreditSummary;
  /** Customers read it in the invoice's locale, staff in the staff locale. */
  readonly recipient:
    | { readonly audience: "customer"; readonly locale: Locale }
    | { readonly audience: "internal" };
};

const recipientLocale = ({ recipient }: InvoiceDeliveryEmailProps): Locale =>
  recipient.audience === "customer" ? recipient.locale : staffLocale;

/** The invoice's title and number; the subject and inbox preview. */
export const invoiceDeliveryEmailTitle = (props: InvoiceDeliveryEmailProps) =>
  `${m.invoiceTitle({}, { locale: recipientLocale(props) })} ${props.invoiceNumber}`;

const invoiceDeliveryEmailCopy = (props: InvoiceDeliveryEmailProps) => {
  const { invoice, invoiceNumber } = props;
  const locale = recipientLocale(props);

  return Match.value(props.recipient.audience).pipe(
    Match.when("customer", () => ({
      heading: m.invoiceEmailHeading({}, { locale }),
      body: Match.value(invoice).pipe(
        Match.whenOr(
          { source: "reservation" },
          { source: "pass-purchase" },
          ({ orderId }) =>
            m.invoiceEmailBody({ invoiceNumber, orderId }, { locale })
        ),
        Match.when({ source: "manual", requestsPayment: true }, () =>
          m.invoiceManualEmailBodyPaymentDetails({ invoiceNumber }, { locale })
        ),
        Match.when({ source: "manual", requestsPayment: false }, () =>
          m.invoiceManualEmailBody({ invoiceNumber }, { locale })
        ),
        Match.exhaustive
      ),
    })),
    Match.when("internal", () => ({
      heading: m.invoiceEmailInternalHeading({}, { locale }),
      body: Match.value(invoice).pipe(
        Match.whenOr(
          { source: "reservation" },
          { source: "pass-purchase" },
          ({ orderId }) =>
            m.invoiceEmailInternalBody({ invoiceNumber, orderId }, { locale })
        ),
        Match.when({ source: "manual" }, () =>
          m.invoiceManualEmailInternalBody({ invoiceNumber }, { locale })
        ),
        Match.exhaustive
      ),
    })),
    Match.exhaustive
  );
};

const invoiceDeliveryCreditNoteCopy = (
  props: InvoiceDeliveryEmailProps
): string | null => {
  if (!props.creditSummary) return null;
  const locale = recipientLocale(props);
  const params = {
    creditNoteNumbers: props.creditSummary.creditNoteNumbers.join(", "),
    creditedAmount: props.creditSummary.creditedAmount,
    remainingAmount: props.creditSummary.remainingAmount,
  };
  return props.creditSummary.paid
    ? m.invoiceEmailPartialCreditPaid(params, { locale })
    : m.invoiceEmailPartialCreditDue(params, { locale });
};

/** Covers an issued invoice's PDF attachment for a customer or staff. */
export function InvoiceDeliveryEmail(props: InvoiceDeliveryEmailProps) {
  const { heading, body } = invoiceDeliveryEmailCopy(props);
  const creditSummaryLine = invoiceDeliveryCreditNoteCopy(props);

  return (
    <WorkspaceEmailLayout
      locale={recipientLocale(props)}
      preview={invoiceDeliveryEmailTitle(props)}
    >
      <WorkspaceEmailHeading>{heading}</WorkspaceEmailHeading>
      <WorkspaceEmailBody>{body}</WorkspaceEmailBody>
      {creditSummaryLine ? (
        <WorkspaceEmailBody>{creditSummaryLine}</WorkspaceEmailBody>
      ) : null}
    </WorkspaceEmailLayout>
  );
}

InvoiceDeliveryEmail.PreviewProps = invoiceDeliveryPreviewProps;

export default InvoiceDeliveryEmail;
