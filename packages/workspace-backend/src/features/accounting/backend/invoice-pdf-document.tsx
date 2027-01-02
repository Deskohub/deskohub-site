import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type { RecordedInvoicePayment } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import { Document, Image, Page, Text, View } from "@react-pdf/renderer";
import { Effect } from "effect";
import type { ReactElement } from "react";
import type { InvoiceDocument } from "../invoice-document-schema";
import {
  formatInvoicePlainDate,
  getInvoicePresentation,
  type InvoicePresentation,
} from "../invoice-presentation";
import {
  formatInvoiceTotal,
  type InvoicePartialCreditAdjustment,
} from "../invoice-settlement";
import {
  AccountingDocumentFooter,
  AccountingDocumentHeader,
  AccountingDocumentParties,
  AccountingDocumentVatNote,
  renderAccountingDocumentPdf,
  accountingDocumentPdfStyles as styles,
} from "./accounting-document-pdf";
import {
  getInvoicePaymentRequest,
  type InvoicePaymentRequest,
} from "./invoice-payment-qr";

import { InvoicePdfRenderingError } from "./invoice-pdf";

/** Renders an invoice's PDF; loads the PDF renderer, so only the facade imports it. */
export const renderInvoicePdfDocument = (
  document: InvoiceDocument,
  recordedPayment: RecordedInvoicePayment | null,
  partialCredits: readonly InvoicePartialCreditAdjustment[] = []
): Effect.Effect<Buffer, InvoicePdfRenderingError> =>
  getInvoicePaymentRequest(document, recordedPayment, partialCredits).pipe(
    Effect.mapError(
      () =>
        new InvoicePdfRenderingError({
          message: "Invoice payment QR code could not be rendered.",
        })
    ),
    Effect.flatMap((payment) =>
      renderAccountingDocumentPdf(
        <InvoicePdfDocument
          document={document}
          partialCredits={partialCredits}
          payment={payment}
          recordedPayment={recordedPayment}
        />,
        () =>
          new InvoicePdfRenderingError({
            message: "Invoice PDF could not be rendered.",
          })
      )
    ),
    Effect.withTracerEnabled(false)
  );

const InvoicePdfDocument = ({
  document,
  partialCredits,
  payment,
  recordedPayment,
}: {
  readonly document: InvoiceDocument;
  readonly partialCredits: readonly InvoicePartialCreditAdjustment[];
  readonly payment: InvoicePaymentRequest | null;
  readonly recordedPayment: RecordedInvoicePayment | null;
}): ReactElement => {
  const presentation = getInvoicePresentation(
    document,
    recordedPayment,
    partialCredits
  );
  const issuedAt = new Date(document.issuedAt);
  const compactPage = Boolean(payment || presentation.creditSummary);
  const compactCreditLayout = Boolean(presentation.creditSummary);

  return (
    <Document
      author={document.supplier.legalName}
      creationDate={issuedAt}
      creator="Deskohub Workspace"
      language={document.locale}
      modificationDate={issuedAt}
      subject={`${presentation.title} ${document.invoiceNumber}`}
      title={`${presentation.title} ${document.invoiceNumber}`}
    >
      <Page
        size="A4"
        style={compactPage ? [styles.page, styles.manualPage] : styles.page}
      >
        <AccountingDocumentHeader
          compact={compactCreditLayout}
          number={presentation.invoiceNumber}
          status={presentation.status}
          title={presentation.title}
        />

        <View
          style={
            compactCreditLayout
              ? [styles.factColumns, styles.compactFactColumns]
              : styles.factColumns
          }
          wrap={false}
        >
          {presentation.factColumns.map((column) => (
            <View key={column[0].label} style={styles.factColumn}>
              {column.map((fact) =>
                fact ? (
                  <View key={fact.label} style={styles.fact}>
                    <Text style={styles.label}>{fact.label}</Text>
                    <Text style={styles.factValue}>{fact.value}</Text>
                  </View>
                ) : null
              )}
            </View>
          ))}
        </View>

        <AccountingDocumentParties
          buyer={presentation.buyer}
          compact={compactCreditLayout}
          supplier={presentation.supplier}
        />

        <InvoiceLines
          compact={compactCreditLayout}
          presentation={presentation}
        />

        {payment ? (
          <PaymentRequest payment={payment} locale={document.locale} />
        ) : null}

        <AccountingDocumentVatNote statement={presentation.vatStatement} />

        <AccountingDocumentFooter text={presentation.footer} />
      </Page>
    </Document>
  );
};

const PaymentRequest = ({
  payment,
  locale,
}: {
  readonly payment: InvoicePaymentRequest;
  readonly locale: Locale;
}): ReactElement => {
  const labels = {
    heading: m.invoicePaymentRequestHeading({}, { locale }),
    account: m.invoicePaymentRequestAccount({}, { locale }),
    iban: m.invoicePaymentRequestIban({}, { locale }),
    amount: m.invoiceAmountLabel({}, { locale }),
    variableSymbol: m.invoicePaymentRequestVariableSymbol({}, { locale }),
    dueDate: m.invoicePaymentRequestDueDate({}, { locale }),
  };
  return (
    <View style={styles.paymentRequest} wrap={false}>
      <View style={styles.paymentDetails}>
        <Text style={styles.sectionHeading}>{labels.heading}</Text>
        <Text>{`${labels.account}: ${payment.accountNumber}`}</Text>
        <Text>{`${labels.iban}: ${payment.iban}`}</Text>
        <Text>{`BIC: ${payment.bic}`}</Text>
        <Text>{`${labels.amount}: ${formatInvoiceTotal(payment, locale)}`}</Text>
        <Text>{`${labels.variableSymbol}: ${payment.variableSymbol}`}</Text>
        <Text>{`${labels.dueDate}: ${formatInvoicePlainDate(payment.dueDate, locale)}`}</Text>
      </View>
      {payment.qrCode ? (
        <Image
          src={`data:image/png;base64,${payment.qrCode.toString("base64")}`}
          style={styles.paymentQr}
        />
      ) : null}
    </View>
  );
};

const InvoiceLines = ({
  compact,
  presentation,
}: {
  readonly compact: boolean;
  readonly presentation: InvoicePresentation;
}): ReactElement => (
  <View
    style={
      compact
        ? [styles.linesSection, styles.compactLinesSection]
        : styles.linesSection
    }
  >
    <View style={styles.lineHeader} fixed>
      <Text style={styles.lineDescription}>
        {presentation.lineDescriptionHeading}
      </Text>
      <Text style={styles.lineAmount}>{presentation.lineAmountHeading}</Text>
    </View>
    {presentation.lines.map((line, index) => (
      <View
        // biome-ignore lint/suspicious/noArrayIndexKey: Issued invoice lines are ordered and may contain duplicate descriptions and amounts.
        key={`${line.kind}-${index}`}
        style={line.kind === "discount" ? styles.discountLine : styles.line}
        wrap={false}
      >
        <Text style={styles.lineDescription}>{line.description}</Text>
        <Text style={styles.lineAmount}>{line.amount}</Text>
      </View>
    ))}
    {presentation.creditSummary ? (
      <View style={styles.creditSummarySection} wrap={false}>
        <View style={styles.creditSummaryRow}>
          <Text style={styles.creditSummaryLabel}>
            {presentation.creditSummary.issuedTotalLabel}
          </Text>
          <Text style={styles.creditSummaryAmount}>
            {presentation.creditSummary.issuedTotal}
          </Text>
        </View>
        {presentation.creditSummary.credits.map((credit) => (
          <View key={credit.label} style={styles.creditSummaryDeduction}>
            <Text style={styles.creditSummaryLabel}>{credit.label}</Text>
            <Text style={styles.creditSummaryAmount}>{credit.amount}</Text>
          </View>
        ))}
      </View>
    ) : null}
    <View
      style={
        compact ? [styles.totalLine, styles.compactTotalLine] : styles.totalLine
      }
      wrap={false}
    >
      <Text style={styles.totalLabel}>{presentation.totalLabel}</Text>
      <Text style={styles.totalAmount}>{presentation.total}</Text>
    </View>
  </View>
);
