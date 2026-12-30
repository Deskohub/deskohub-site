import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { Match } from "effect";
import { getCorrectiveDocumentSettlementSentence } from "../features/accounting/corrective-document-presentation";
import type { CorrectiveDocument } from "../features/accounting/corrective-document-schema";
import {
  WorkspaceEmailBody,
  WorkspaceEmailHeading,
} from "./_components/workspace-email-content";
import { WorkspaceEmailLayout } from "./_components/workspace-email-layout";
import { invoiceCancellationNoticePreviewProps } from "./_fixtures/preview-props";

export type InvoiceCancellationNoticeEmailProps = {
  /** Defaults to `"invoice-cancellation"` for full-cancellation previews. */
  readonly documentKind?: CorrectiveDocument["documentKind"];
  readonly invoiceNumber: string;
  /** The attached corrective document's number. */
  readonly documentNumber: string;
  readonly invoice:
    | { readonly source: "reservation"; readonly orderId: string }
    | { readonly source: "pass-purchase"; readonly orderId: string }
    | { readonly source: "manual" };
  /** What the corrective document means for the customer's money. */
  readonly settlement: Pick<
    CorrectiveDocument,
    "currency" | "settlement" | "total"
  > & { readonly refundedAt?: CorrectiveDocument["refundedAt"] };
  /** Customers read it in the document's locale, staff in the staff locale. */
  readonly recipient:
    | { readonly audience: "customer"; readonly locale: Locale }
    | { readonly audience: "internal" };
};

const recipientLocale = ({
  recipient,
}: InvoiceCancellationNoticeEmailProps): Locale =>
  recipient.audience === "customer" ? recipient.locale : staffLocale;

const isPartialCredit = (props: InvoiceCancellationNoticeEmailProps) =>
  props.documentKind === "invoice-partial-credit";

/** The corrected invoice's number; the subject and inbox preview. */
export const invoiceCancellationNoticeEmailTitle = (
  props: InvoiceCancellationNoticeEmailProps
) =>
  isPartialCredit(props)
    ? m.invoicePartialCreditNoticeTitle(
        { invoiceNumber: props.invoiceNumber },
        { locale: recipientLocale(props) }
      )
    : m.invoiceCancellationNoticeTitle(
        { invoiceNumber: props.invoiceNumber },
        { locale: recipientLocale(props) }
      );

const invoiceCancellationNoticeCopy = (
  props: InvoiceCancellationNoticeEmailProps
) => {
  const { invoice, invoiceNumber, documentNumber } = props;
  const locale = recipientLocale(props);
  const partial = isPartialCredit(props);

  return Match.value(props.recipient.audience).pipe(
    Match.when("customer", () => ({
      heading: partial
        ? m.invoicePartialCreditNoticeHeading({}, { locale })
        : m.invoiceCancellationNoticeHeading({}, { locale }),
      body: Match.value(invoice).pipe(
        Match.whenOr(
          { source: "reservation" },
          { source: "pass-purchase" },
          ({ orderId }) =>
            partial
              ? m.invoicePartialCreditNoticeBody(
                  { invoiceNumber, orderId, documentNumber },
                  { locale }
                )
              : m.invoiceCancellationNoticeBody(
                  { invoiceNumber, orderId, documentNumber },
                  { locale }
                )
        ),
        Match.when({ source: "manual" }, () =>
          partial
            ? m.invoicePartialCreditNoticeManualBody(
                { invoiceNumber, documentNumber },
                { locale }
              )
            : m.invoiceCancellationNoticeManualBody(
                { invoiceNumber, documentNumber },
                { locale }
              )
        ),
        Match.exhaustive
      ),
      settlement: getCorrectiveDocumentSettlementSentence({
        ...props.settlement,
        documentKind: props.documentKind,
        locale,
      }),
    })),
    Match.when("internal", () => ({
      heading: partial
        ? m.invoicePartialCreditNoticeInternalHeading({}, { locale })
        : m.invoiceCancellationNoticeInternalHeading({}, { locale }),
      body: Match.value(invoice).pipe(
        Match.whenOr(
          { source: "reservation" },
          { source: "pass-purchase" },
          ({ orderId }) =>
            partial
              ? m.invoicePartialCreditNoticeInternalBody(
                  { invoiceNumber, orderId, documentNumber },
                  { locale }
                )
              : m.invoiceCancellationNoticeInternalBody(
                  { invoiceNumber, orderId, documentNumber },
                  { locale }
                )
        ),
        Match.when({ source: "manual" }, () =>
          partial
            ? m.invoicePartialCreditNoticeManualInternalBody(
                { invoiceNumber, documentNumber },
                { locale }
              )
            : m.invoiceCancellationNoticeManualInternalBody(
                { invoiceNumber, documentNumber },
                { locale }
              )
        ),
        Match.exhaustive
      ),
      settlement: null,
    })),
    Match.exhaustive
  );
};

/**
 * Tells a recipient of an issued invoice that it was cancelled or partially
 * credited; the attached corrective document shows the reduction. It never
 * asks for payment.
 */
export function InvoiceCancellationNoticeEmail(
  props: InvoiceCancellationNoticeEmailProps
) {
  const { heading, body, settlement } = invoiceCancellationNoticeCopy(props);

  return (
    <WorkspaceEmailLayout
      locale={recipientLocale(props)}
      preview={invoiceCancellationNoticeEmailTitle(props)}
    >
      <WorkspaceEmailHeading>{heading}</WorkspaceEmailHeading>
      <WorkspaceEmailBody>{body}</WorkspaceEmailBody>
      {settlement ? (
        <WorkspaceEmailBody>{settlement}</WorkspaceEmailBody>
      ) : null}
    </WorkspaceEmailLayout>
  );
}

InvoiceCancellationNoticeEmail.PreviewProps =
  invoiceCancellationNoticePreviewProps;

export default InvoiceCancellationNoticeEmail;
