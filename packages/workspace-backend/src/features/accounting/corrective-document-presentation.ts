import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { temporalInstantToPlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { BigDecimal, Match } from "effect";
import type { CorrectiveDocument } from "./corrective-document-schema";
import {
  formatDocumentInstant,
  getAccountingDocumentPartiesPresentation,
  getSupplierVatStatement,
  type InvoicePresentationParty,
} from "./invoice-presentation";
import { formatInvoiceTotal } from "./invoice-settlement";

interface CorrectiveDocumentPresentationFact {
  readonly label: string;
  readonly value: string;
}

/** What a corrective document prints, in its own locale. */
export interface CorrectiveDocumentPresentation {
  readonly locale: Locale;
  readonly title: string;
  readonly documentNumber: string;
  readonly status: string;
  readonly reference: string;
  readonly factColumns: readonly [
    readonly CorrectiveDocumentPresentationFact[],
    readonly CorrectiveDocumentPresentationFact[],
  ];
  readonly supplier: InvoicePresentationParty;
  readonly buyer: InvoicePresentationParty;
  readonly lineDescriptionHeading: string;
  readonly lineAmountHeading: string;
  readonly lines: readonly {
    readonly description: string;
    readonly amount: string;
  }[];
  readonly totalLabel: string;
  readonly total: string;
  readonly settlement: string;
  /** The VAT status statement of the invoice it corrects, if that status has one. */
  readonly vatStatement: string | undefined;
  readonly footer: string;
}

const differsByPragueDate = (firstIso: string, secondIso: string): boolean => {
  const timeZone = workspaceSiteConstants.location.timeZone;
  return (
    Temporal.PlainDate.compare(
      temporalInstantToPlainDate({
        instant: Temporal.Instant.from(firstIso),
        timeZone,
      }),
      temporalInstantToPlainDate({
        instant: Temporal.Instant.from(secondIso),
        timeZone,
      })
    ) !== 0
  );
};

/**
 * The corrective document's printed presentation, built only from its stored
 * facts: the parties and lines it copied from the corrected invoice, never
 * current data.
 */
export const getCorrectiveDocumentPresentation = (
  document: CorrectiveDocument
): CorrectiveDocumentPresentation => {
  const { locale } = document;
  const isPartial = document.documentKind === "invoice-partial-credit";
  const amount = (value: string) =>
    formatCorrectiveAmount(value, document.currency, locale);
  const invoiceDate = formatDocumentInstant(
    document.correctedInvoice.issuedAt,
    locale
  );
  const priorNumbers = document.priorCorrectiveDocumentNumbers ?? [];
  let reference: string;
  if (isPartial) {
    reference = m.correctiveDocumentPartialCreditReference(
      { invoiceNumber: document.correctedInvoice.invoiceNumber, invoiceDate },
      { locale }
    );
  } else if (priorNumbers.length > 0) {
    reference = m.correctiveDocumentRemainingBalanceReference(
      {
        invoiceNumber: document.correctedInvoice.invoiceNumber,
        invoiceDate,
        priorDocumentNumbers: priorNumbers.join(", "),
      },
      { locale }
    );
  } else {
    reference = m.correctiveDocumentReference(
      {
        invoiceNumber: document.correctedInvoice.invoiceNumber,
        invoiceDate,
      },
      { locale }
    );
  }

  const rightColumn: CorrectiveDocumentPresentationFact[] = [
    {
      label: m.correctiveDocumentIssueDateLabel({}, { locale }),
      value: formatDocumentInstant(document.issuedAt, locale),
    },
    ...(document.eventAt &&
    differsByPragueDate(document.eventAt, document.issuedAt)
      ? [
          {
            label: m.correctiveDocumentEventDateLabel({}, { locale }),
            value: formatDocumentInstant(document.eventAt, locale),
          },
        ]
      : []),
    {
      label: m.correctiveDocumentCauseLabel({}, { locale }),
      value: Match.value(document.cause).pipe(
        Match.when("invoice_cancellation", () =>
          m.correctiveDocumentCauseInvoiceCancellation({}, { locale })
        ),
        Match.when("reservation_cancellation", () =>
          m.correctiveDocumentCauseReservationCancellation({}, { locale })
        ),
        Match.when("customer_withdrawal", () =>
          m.correctiveDocumentCauseCustomerWithdrawal({}, { locale })
        ),
        Match.when("partial_credit", () =>
          m.correctiveDocumentCausePartialCredit({}, { locale })
        ),
        Match.exhaustive
      ),
    },
  ];

  return {
    locale,
    title: isPartial
      ? m.correctiveDocumentPartialCreditTitle({}, { locale })
      : m.correctiveDocumentTitle({}, { locale }),
    documentNumber: document.documentNumber,
    status: isPartial
      ? m.correctiveDocumentPartialCreditStatus({}, { locale })
      : m.correctiveDocumentStatus({}, { locale }),
    reference,
    factColumns: [
      [
        {
          label: m.correctiveDocumentNumberLabel({}, { locale }),
          value: document.documentNumber,
        },
        {
          label: m.correctiveDocumentCorrectedInvoiceLabel({}, { locale }),
          value: document.correctedInvoice.invoiceNumber,
        },
      ],
      rightColumn,
    ],
    ...getAccountingDocumentPartiesPresentation(document),
    lineDescriptionHeading: m.invoiceDescriptionLabel({}, { locale }),
    lineAmountHeading: m.invoiceAmountLabel({}, { locale }),
    lines: document.lines.map((line) => ({
      description: line.description,
      amount: amount(line.amount),
    })),
    totalLabel: m.invoiceManualTotal({}, { locale }),
    total: amount(document.total),
    settlement: getCorrectiveDocumentSettlementSentence(document),
    vatStatement: getSupplierVatStatement(document.supplier, locale),
    footer: `${document.supplier.legalName} · ${document.supplier.contactEmail}`,
  };
};

/**
 * What the corrective document means for the buyer's money: the credited
 * amount was already refunded on a recorded date, goes back to them, or
 * nothing is paid or refunded.
 */
export const getCorrectiveDocumentSettlementSentence = (
  document: Pick<
    CorrectiveDocument,
    "currency" | "locale" | "settlement" | "total"
  > & {
    readonly documentKind?: CorrectiveDocument["documentKind"];
    readonly refundedAt?: CorrectiveDocument["refundedAt"];
  }
): string => {
  const { locale } = document;
  const formattedAmount = formatInvoiceTotal(
    {
      amount: BigDecimal.format(
        BigDecimal.abs(BigDecimal.fromStringUnsafe(document.total))
      ),
      currency: document.currency,
    },
    locale
  );
  return Match.value(document.settlement).pipe(
    Match.when("refund_due", () => {
      if (document.refundedAt !== undefined) {
        const date = formatDocumentInstant(document.refundedAt, locale);
        return document.documentKind === "invoice-partial-credit"
          ? m.correctiveDocumentPartialCreditSettlementRefunded(
              { amount: formattedAmount, date },
              { locale }
            )
          : m.correctiveDocumentSettlementRefunded(
              { amount: formattedAmount, date },
              { locale }
            );
      }
      return document.documentKind === "invoice-partial-credit"
        ? m.correctiveDocumentPartialCreditSettlementRefundDue(
            { amount: formattedAmount },
            { locale }
          )
        : m.correctiveDocumentSettlementRefundDue(
            { amount: formattedAmount },
            { locale }
          );
    }),
    Match.when("nothing_due", () =>
      m.correctiveDocumentSettlementNothingDue({}, { locale })
    ),
    Match.exhaustive
  );
};

/** A negated amount prints with a minus sign, like an invoice discount. */
const formatCorrectiveAmount = (
  amount: string,
  currency: string,
  locale: Locale
) => formatInvoiceTotal({ amount, currency }, locale).replace(/^-/, "−");
