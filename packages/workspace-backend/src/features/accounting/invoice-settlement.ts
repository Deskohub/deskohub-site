import { formatCurrencyAmount } from "@deskohub/i18n/currency";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { InvoicePartialCreditFact } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { RecordedInvoicePayment } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import type { InvoiceVariableSymbol } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { findWorkspaceCurrencyDefinition } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  moneyToDecimalString,
  toPlainDecimalString,
} from "@deskohub/workspace-domain/shared/money/money";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { BigDecimal, Data, Match } from "effect";
import {
  type InvoiceDocument,
  isLineItemInvoiceDocument,
} from "./invoice-document-schema";

/** What an issued invoice tells its buyer about payment. */
export type InvoiceSettlement = Data.TaggedEnum<{
  Paid: {
    /**
     * The payment date a manual invoice states or was recorded with. A
     * reservation invoice records the payment instant (`paidAt`) on the
     * document instead.
     */
    readonly paidOn: PlainDate | null;
    /** The bank payment reference, printed only when money changed hands. */
    readonly variableSymbol: InvoiceVariableSymbol | null;
  };
  PaymentRequested: {
    readonly dueDate: PlainDate;
    readonly variableSymbol: InvoiceVariableSymbol;
  };
  NothingDue: {
    /** The due date a manual invoice was issued with, though nothing is due. */
    readonly statedDueDate: PlainDate | null;
  };
}>;

export const InvoiceSettlement = Data.taggedEnum<InvoiceSettlement>();

/** The exact amount an invoice totals to, as the invoice states it. */
export type InvoiceTotal = {
  /** Exact decimal text, such as "1234.5" or "410.00"; never rounded. */
  readonly amount: string;
  readonly currency: string;
};

export type InvoicePaymentStatus = "paid" | "issued" | "due" | "overdue";

/** Partial credit note facts that reduce an invoice's payable or net-paid amount. */
export type InvoicePartialCreditAdjustment = Pick<
  InvoicePartialCreditFact,
  "documentNumber" | "creditedAmount" | "currency"
>;

/**
 * How an invoice with a zero or negative total settles, per invoice kind. The
 * product policy is undecided; these keep the outcomes already-issued invoices
 * show. A manual invoice recorded as paid stays paid whatever its total.
 */
const nonPositiveTotalSettlement: Readonly<
  Record<"reservation" | "manual", "Paid" | "NothingDue">
> = {
  reservation: "Paid",
  manual: "NothingDue",
};

export const getInvoiceTotal = (document: InvoiceDocument): InvoiceTotal =>
  isLineItemInvoiceDocument(document)
    ? {
        // Issuance stores the sum as `BigDecimal.format` writes it, which
        // turns large totals into scientific notation.
        amount: toPlainDecimalString(
          BigDecimal.fromStringUnsafe(document.total)
        ),
        currency: document.currency,
      }
    : {
        amount: moneyToDecimalString(document.quote.payment.expectedPrice),
        currency: document.quote.payment.expectedPrice.currency,
      };

/** Formats the exact invoice total, never rounded; render it on the server. */
export const formatInvoiceTotal = (total: InvoiceTotal, locale: Locale) =>
  formatCurrencyAmount({
    amount: total.amount,
    currency: total.currency,
    locale,
    fractionDigits: findWorkspaceCurrencyDefinition(total.currency)?.exponent,
  });

/**
 * The invoice's remaining amount after any issued partial credit notes,
 * clamped at zero. Without partial credits this is the exact issued total.
 */
export const getInvoiceEffectiveTotal = (
  document: InvoiceDocument,
  partialCredits: readonly InvoicePartialCreditAdjustment[] = []
): InvoiceTotal => {
  const issued = getInvoiceTotal(document);
  if (partialCredits.length === 0) return issued;
  const zero = BigDecimal.fromNumberUnsafe(0);
  const credited = partialCredits.reduce(
    (sum, credit) =>
      BigDecimal.sum(sum, BigDecimal.fromStringUnsafe(credit.creditedAmount)),
    zero
  );
  const remaining = BigDecimal.subtract(
    BigDecimal.fromStringUnsafe(issued.amount),
    credited
  );
  return {
    amount: BigDecimal.isLessThanOrEqualTo(remaining, zero)
      ? "0"
      : toPlainDecimalString(remaining),
    currency: issued.currency,
  };
};

/**
 * `recordedPayment` and `partialCredits` are the invoice's own: the document of
 * an invoice paid or partially credited after issuance never changes, so read
 * them together.
 */
export const getInvoiceSettlement = (
  document: InvoiceDocument,
  recordedPayment: RecordedInvoicePayment | null,
  partialCredits: readonly InvoicePartialCreditAdjustment[] = []
): InvoiceSettlement => {
  const positiveTotal = BigDecimal.isPositive(
    BigDecimal.fromStringUnsafe(
      getInvoiceEffectiveTotal(document, partialCredits).amount
    )
  );
  if (!isLineItemInvoiceDocument(document)) {
    return positiveTotal
      ? paidWithoutStatedDate()
      : settleNonPositiveTotal("reservation", null);
  }
  // A manual invoice issued as paid stores its payment; a due one stores only
  // its `dueDate`, and its payment is recorded beside it.
  const paid = (paidOn: PlainDate) =>
    InvoiceSettlement.Paid({
      paidOn,
      variableSymbol: positiveTotal ? document.variableSymbol : null,
    });
  if ("payment" in document) return paid(document.payment.date);
  if (recordedPayment) return paid(recordedPayment.paidOn);
  return positiveTotal
    ? InvoiceSettlement.PaymentRequested({
        dueDate: document.dueDate,
        variableSymbol: document.variableSymbol,
      })
    : settleNonPositiveTotal("manual", document.dueDate);
};

/** The payment status operators see; `today` is the Prague calendar date. */
export const getInvoicePaymentStatus = (
  document: InvoiceDocument,
  recordedPayment: RecordedInvoicePayment | null,
  today: PlainDate,
  partialCredits: readonly InvoicePartialCreditAdjustment[] = []
): InvoicePaymentStatus =>
  Match.value(
    getInvoiceSettlement(document, recordedPayment, partialCredits)
  ).pipe(
    Match.tagsExhaustive({
      Paid: () => "paid" as const,
      NothingDue: () => "issued" as const,
      PaymentRequested: ({ dueDate }) => {
        if (dueDate < today) return "overdue";
        return dueDate === today ? "due" : "issued";
      },
    })
  );

const paidWithoutStatedDate = () =>
  InvoiceSettlement.Paid({ paidOn: null, variableSymbol: null });

const settleNonPositiveTotal = (
  kind: keyof typeof nonPositiveTotalSettlement,
  statedDueDate: PlainDate | null
): InvoiceSettlement =>
  nonPositiveTotalSettlement[kind] === "Paid"
    ? paidWithoutStatedDate()
    : InvoiceSettlement.NothingDue({ statedDueDate });
