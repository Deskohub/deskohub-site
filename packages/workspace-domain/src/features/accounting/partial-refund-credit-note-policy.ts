import { BigDecimal, Option } from "effect";
import type { Money } from "../../shared/money/money";
import {
  type PlainDate,
  plainDateStringSchema,
  temporalInstantToPlainDate,
} from "../../shared/utils/temporal";
import type { PaymentRefundState } from "../checkout/payment-attempt-states";
import type {
  InvoiceCancellationCause,
  InvoicePartialCreditCause,
} from "./invoice-cancellation";

/**
 * Single policy module for credit notes after a partial refund:
 *
 * A partial refund issues a corrective document for the refunded portion only,
 * keeping the original invoice valid for the remaining balance. A full
 * withdrawal (or cancelling the entire remaining balance) cancels the invoice.
 */

const decimalAmountPattern = /^[0-9]+(?:\.[0-9]{1,2})?$/;

/** Converts minor-unit `Money` to an exact decimal string (e.g. `125000`, exp `2` -> `"1250.00"`). */
export const moneyToDecimalString = (
  money: Pick<Money, "value" | "exponent">
): string => {
  const negative = money.value < 0;
  const digits = Math.abs(money.value)
    .toString()
    .padStart(money.exponent + 1, "0");
  if (money.exponent === 0) return negative ? `-${digits}` : digits;
  const whole = digits.slice(0, digits.length - money.exponent);
  const fraction = digits.slice(digits.length - money.exponent);
  return `${negative ? "-" : ""}${whole}.${fraction}`;
};

/** Exact sum of decimal amount strings, formatted with two fractional digits when non-integer or matching input precision. */
export const sumDecimalAmounts = (amounts: readonly string[]): string => {
  const total = amounts.reduce(
    (sum, amount) => BigDecimal.sum(sum, BigDecimal.fromStringUnsafe(amount)),
    BigDecimal.fromNumberUnsafe(0)
  );
  return formatExactDecimal(total);
};

/** Remaining uncredited balance of an invoice (`max(0, invoiceTotal - alreadyCredited)`). */
export const remainingInvoiceAmount = (input: {
  readonly invoiceTotal: string;
  readonly alreadyCredited: string;
}): string => {
  const total = BigDecimal.fromStringUnsafe(input.invoiceTotal);
  const credited = BigDecimal.fromStringUnsafe(input.alreadyCredited);
  const remaining = BigDecimal.subtract(total, credited);
  return BigDecimal.isLessThanOrEqualTo(
    remaining,
    BigDecimal.fromNumberUnsafe(0)
  )
    ? "0.00"
    : formatExactDecimal(remaining);
};

export type CreditNoteScopeDecision =
  | { readonly kind: "none" }
  | { readonly kind: "full_cancellation"; readonly creditedAmount: string }
  | { readonly kind: "partial_credit"; readonly creditedAmount: string };

/**
 * Decides what corrective document a customer withdrawal owes an issued
 * invoice under `PARTIAL_REFUND_CREDIT_NOTE_RULE`.
 *
 * - Full withdrawal: always cancels the invoice for its remaining uncredited
 *   balance (including a 0.00 fully-discounted invoice).
 * - Partial withdrawal with 0 refunded (e.g. zero unstarted units): issues no
 *   corrective document and leaves the invoice valid.
 * - Partial withdrawal with a positive refund less than the remaining invoice
 *   balance: issues a partial credit note for the refunded amount only.
 * - Partial withdrawal whose refund equals or exceeds the remaining balance
 *   (e.g. after earlier partial credits): cancels the invoice for the exact
 *   remaining balance so total credited never exceeds the invoice total.
 */
export const resolveWithdrawalCreditNoteScope = (input: {
  readonly invoiceTotal: string;
  readonly alreadyCredited: string;
  readonly refundAmount: Pick<Money, "value" | "exponent">;
  readonly isFullWithdrawal: boolean;
}): CreditNoteScopeDecision => {
  const zero = BigDecimal.fromNumberUnsafe(0);
  const total = BigDecimal.fromStringUnsafe(input.invoiceTotal);
  const credited = BigDecimal.fromStringUnsafe(input.alreadyCredited);
  const remaining = BigDecimal.subtract(total, credited);
  const remainingClamped = BigDecimal.isLessThanOrEqualTo(remaining, zero)
    ? zero
    : remaining;

  if (input.isFullWithdrawal) {
    return {
      kind: "full_cancellation",
      creditedAmount: formatExactDecimal(remainingClamped),
    };
  }

  const refund = BigDecimal.fromStringUnsafe(
    moneyToDecimalString(input.refundAmount)
  );
  if (
    BigDecimal.isLessThanOrEqualTo(refund, zero) ||
    BigDecimal.isLessThanOrEqualTo(remainingClamped, zero)
  ) {
    return { kind: "none" };
  }

  if (BigDecimal.isGreaterThanOrEqualTo(refund, remainingClamped)) {
    return {
      kind: "full_cancellation",
      creditedAmount: formatExactDecimal(remainingClamped),
    };
  }

  return {
    kind: "partial_credit",
    creditedAmount: formatExactDecimal(refund),
  };
};

/**
 * Suggests a partial credit amount for an administrator when the invoice's
 * payment attempt records a partial refund that has not yet been credited in
 * full. Returns `null` when no partial refund applies or when the full
 * remaining balance should be cancelled instead.
 */
export const resolveSuggestedPartialCreditAmount = (input: {
  readonly invoiceTotal: string;
  readonly alreadyCredited: string;
  readonly refundedAmount: Pick<Money, "value" | "exponent"> | null;
}): string | null => {
  if (!input.refundedAmount || input.refundedAmount.value <= 0) return null;
  const zero = BigDecimal.fromNumberUnsafe(0);
  const total = BigDecimal.fromStringUnsafe(input.invoiceTotal);
  const credited = BigDecimal.fromStringUnsafe(input.alreadyCredited);
  const remaining = BigDecimal.subtract(total, credited);
  if (BigDecimal.isLessThanOrEqualTo(remaining, zero)) return null;

  const refunded = BigDecimal.fromStringUnsafe(
    moneyToDecimalString(input.refundedAmount)
  );
  // Only suggest a partial credit when the refund itself is strictly less than
  // the original invoice total; a full refund calls for full cancellation.
  if (BigDecimal.isGreaterThanOrEqualTo(refunded, total)) return null;

  const uncreditedRefund = BigDecimal.subtract(refunded, credited);
  if (
    BigDecimal.isLessThanOrEqualTo(uncreditedRefund, zero) ||
    BigDecimal.isGreaterThanOrEqualTo(uncreditedRefund, remaining)
  ) {
    return null;
  }
  return formatExactDecimal(uncreditedRefund);
};

export type PartialCreditValidationResult =
  | { readonly ok: true; readonly normalized: string }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid_format"
        | "not_positive"
        | "must_be_less_than_remaining";
    };

/**
 * Validates a staff-requested partial credit amount against an invoice's
 * remaining uncredited balance. Partial credits must be strictly positive and
 * strictly less than the remaining balance (crediting the entire remaining
 * balance cancels the invoice instead).
 */
export const validatePartialCreditAmount = (input: {
  readonly amount: string;
  readonly invoiceTotal: string;
  readonly alreadyCredited: string;
}): PartialCreditValidationResult => {
  const trimmed = input.amount.trim().replace(",", ".");
  if (!decimalAmountPattern.test(trimmed)) {
    return { ok: false, reason: "invalid_format" };
  }
  const parsed = BigDecimal.fromString(trimmed);
  if (Option.isNone(parsed)) {
    return { ok: false, reason: "invalid_format" };
  }
  const zero = BigDecimal.fromNumberUnsafe(0);
  if (BigDecimal.isLessThanOrEqualTo(parsed.value, zero)) {
    return { ok: false, reason: "not_positive" };
  }
  const remaining = BigDecimal.subtract(
    BigDecimal.fromStringUnsafe(input.invoiceTotal),
    BigDecimal.fromStringUnsafe(input.alreadyCredited)
  );
  if (BigDecimal.isGreaterThanOrEqualTo(parsed.value, remaining)) {
    return { ok: false, reason: "must_be_less_than_remaining" };
  }
  return { ok: true, normalized: formatExactDecimal(parsed.value) };
};

/** Formats a non-negative `BigDecimal` to exact 2-decimal-place text (e.g. `"250.00"`). */
export const formatExactDecimal = (value: BigDecimal.BigDecimal): string => {
  const scaled = BigDecimal.round(value, { scale: 2, mode: "half-from-zero" });
  const raw = BigDecimal.format(scaled);
  const [whole, fraction = ""] = raw.split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
};

/**
 * Recorded payment-attempt refund facts observed at corrective document
 * issuance. Manual invoices marked paid by staff have no recorded payment
 * refund (`null`). `soleRefund` is populated only when the payment provider
 * reported a single refund with its own timestamp and no smaller prior refund
 * was recorded; pre-migration, Fio, and older-release rows leave it `null` or
 * stale relative to `(amount, refundedAt)`.
 */
export interface RecordedPaymentRefund {
  readonly refundState: PaymentRefundState;
  readonly amount: Pick<Money, "value" | "exponent">;
  readonly currency: string;
  readonly refundedAt: Temporal.Instant;
  readonly soleRefund: {
    readonly amountValue: number;
    readonly refundedAt: Temporal.Instant;
  } | null;
}

/**
 * Returns the recorded refund instant ONLY when stored facts prove all of:
 * 1. The corrective document settles as `refund_due`.
 * 2. The refund is finished (`refundState === "refunded"`) in the invoice's currency.
 * 3. Exactly one refund operation was made on that payment with a provider-reported
 *    timestamp, and that sole-refund proof still matches the row's current
 *    `refunded_amount_value` and `refunded_at`.
 * 4. That refund's amount equals this note's credited amount exactly.
 * 5. No other corrective document exists for the same payment attempt, including
 *    on earlier invoices of a restored booking.
 * 6. For a customer withdrawal, the refund is not earlier than the withdrawal submission.
 *
 * Anything else, or anything unknown, returns `null` so the document keeps future-tense wording.
 */
export const resolveAlreadyRefundedAt = (input: {
  readonly cause: InvoiceCancellationCause | InvoicePartialCreditCause;
  readonly settlement: "refund_due" | "nothing_due";
  readonly currency: string;
  readonly creditedAmount: string;
  readonly recordedRefund: RecordedPaymentRefund | null;
  readonly hasOtherCorrectiveDocumentForPaymentAttempt: boolean;
  readonly withdrawalSubmittedAt?: Temporal.Instant | undefined;
}): Temporal.Instant | null => {
  if (input.settlement !== "refund_due") {
    return null;
  }
  if (input.hasOtherCorrectiveDocumentForPaymentAttempt) {
    return null;
  }
  const { recordedRefund } = input;
  if (!recordedRefund) {
    return null;
  }
  if (recordedRefund.refundState !== "refunded") {
    return null;
  }
  if (recordedRefund.currency !== input.currency) {
    return null;
  }
  if (!recordedRefund.soleRefund) {
    return null;
  }
  if (
    recordedRefund.soleRefund.amountValue !== recordedRefund.amount.value ||
    Temporal.Instant.compare(
      recordedRefund.soleRefund.refundedAt,
      recordedRefund.refundedAt
    ) !== 0
  ) {
    return null;
  }
  if (recordedRefund.amount.value <= 0) {
    return null;
  }
  const credited = BigDecimal.fromString(input.creditedAmount.trim());
  if (Option.isNone(credited)) {
    return null;
  }
  const zero = BigDecimal.fromNumberUnsafe(0);
  if (BigDecimal.isLessThanOrEqualTo(credited.value, zero)) {
    return null;
  }
  const refunded = BigDecimal.fromStringUnsafe(
    moneyToDecimalString(recordedRefund.amount)
  );
  if (!BigDecimal.equals(refunded, credited.value)) {
    return null;
  }
  if (input.cause === "customer_withdrawal") {
    if (
      input.withdrawalSubmittedAt === undefined ||
      Temporal.Instant.compare(
        recordedRefund.refundedAt,
        input.withdrawalSubmittedAt
      ) < 0
    ) {
      return null;
    }
  }
  return recordedRefund.refundedAt;
};

export type StaffCorrectiveEventDateValidationResult =
  | { readonly ok: true; readonly eventAt: Temporal.Instant }
  | {
      readonly ok: false;
      readonly reason: "event_date_in_future" | "event_date_before_invoice";
    };

/**
 * Validates a staff-supplied Prague calendar date for a corrective document's
 * accounting event (`eventAt`): must not be in the future and must not predate
 * the corrected invoice's Prague issue date. Resolves valid dates to Prague
 * midnight so Prague-date formatting and day-difference checks match the
 * entered calendar date across DST and year-end boundaries.
 */
export const validateStaffCorrectiveEventDate = (input: {
  readonly eventDate: PlainDate;
  readonly invoiceIssuedOn: PlainDate;
  readonly today: PlainDate;
  readonly timeZone: string;
}): StaffCorrectiveEventDateValidationResult => {
  if (input.eventDate > input.today) {
    return { ok: false, reason: "event_date_in_future" };
  }
  if (input.eventDate < input.invoiceIssuedOn) {
    return { ok: false, reason: "event_date_before_invoice" };
  }
  const eventAt = Temporal.PlainDate.from(input.eventDate)
    .toZonedDateTime({ timeZone: input.timeZone })
    .toInstant();
  return { ok: true, eventAt };
};

/** The Prague calendar date of an invoice's `issuedAt` instant. */
export const invoiceIssuedPlainDate = (
  issuedAt: Temporal.Instant,
  timeZone: string
): PlainDate =>
  plainDateStringSchema.make(
    temporalInstantToPlainDate({
      instant: issuedAt,
      timeZone,
    }).toString()
  );
