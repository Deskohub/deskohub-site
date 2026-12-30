import { describe, expect, test } from "bun:test";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import {
  invoiceIssuedPlainDate,
  moneyToDecimalString,
  remainingInvoiceAmount,
  resolveAlreadyRefundedAt,
  resolveSuggestedPartialCreditAmount,
  resolveWithdrawalCreditNoteScope,
  sumDecimalAmounts,
  validatePartialCreditAmount,
  validateStaffCorrectiveEventDate,
} from "./partial-refund-credit-note-policy";

describe("partial refund credit note policy", () => {
  test("converts minor units to exact decimal strings", () => {
    expect(moneyToDecimalString({ value: 350_000, exponent: 2 })).toBe(
      "3500.00"
    );
    expect(moneyToDecimalString({ value: 5, exponent: 2 })).toBe("0.05");
    expect(moneyToDecimalString({ value: 0, exponent: 2 })).toBe("0.00");
    expect(moneyToDecimalString({ value: 120, exponent: 0 })).toBe("120");
  });

  test("resolves withdrawal credit note scope across full, partial, zero-refund, and already-credited cases", () => {
    // Full withdrawal on uncredited invoice -> full cancellation
    expect(
      resolveWithdrawalCreditNoteScope({
        invoiceTotal: "3500.00",
        alreadyCredited: "0.00",
        refundAmount: { value: 350_000, exponent: 2 },
        isFullWithdrawal: true,
      })
    ).toEqual({ kind: "full_cancellation", creditedAmount: "3500.00" });

    // Full withdrawal on 0 CZK invoice -> full cancellation with 0.00
    expect(
      resolveWithdrawalCreditNoteScope({
        invoiceTotal: "0.00",
        alreadyCredited: "0.00",
        refundAmount: { value: 0, exponent: 2 },
        isFullWithdrawal: true,
      })
    ).toEqual({ kind: "full_cancellation", creditedAmount: "0.00" });

    // Partial withdrawal -> partial credit for refunded part only
    expect(
      resolveWithdrawalCreditNoteScope({
        invoiceTotal: "3500.00",
        alreadyCredited: "0.00",
        refundAmount: { value: 210_000, exponent: 2 },
        isFullWithdrawal: false,
      })
    ).toEqual({ kind: "partial_credit", creditedAmount: "2100.00" });

    // Partial withdrawal with 0 refunded (0 unstarted units) -> no credit note
    expect(
      resolveWithdrawalCreditNoteScope({
        invoiceTotal: "3500.00",
        alreadyCredited: "0.00",
        refundAmount: { value: 0, exponent: 2 },
        isFullWithdrawal: false,
      })
    ).toEqual({ kind: "none" });

    // Partial withdrawal whose refund equals remaining after prior partial credit -> full cancellation for remaining
    expect(
      resolveWithdrawalCreditNoteScope({
        invoiceTotal: "1000.00",
        alreadyCredited: "400.00",
        refundAmount: { value: 60_000, exponent: 2 },
        isFullWithdrawal: false,
      })
    ).toEqual({ kind: "full_cancellation", creditedAmount: "600.00" });

    // Partial withdrawal whose refund would exceed remaining -> capped at remaining (never over-credits)
    expect(
      resolveWithdrawalCreditNoteScope({
        invoiceTotal: "1000.00",
        alreadyCredited: "700.00",
        refundAmount: { value: 50_000, exponent: 2 },
        isFullWithdrawal: false,
      })
    ).toEqual({ kind: "full_cancellation", creditedAmount: "300.00" });
  });

  test("suggests partial credit amount only for uncredited partial refunds", () => {
    expect(
      resolveSuggestedPartialCreditAmount({
        invoiceTotal: "3000.00",
        alreadyCredited: "0.00",
        refundedAmount: { value: 100_000, exponent: 2 },
      })
    ).toBe("1000.00");

    // Already credited that refund -> no suggestion
    expect(
      resolveSuggestedPartialCreditAmount({
        invoiceTotal: "3000.00",
        alreadyCredited: "1000.00",
        refundedAmount: { value: 100_000, exponent: 2 },
      })
    ).toBeNull();

    // Full refund -> null (calls for full cancellation)
    expect(
      resolveSuggestedPartialCreditAmount({
        invoiceTotal: "3000.00",
        alreadyCredited: "0.00",
        refundedAmount: { value: 300_000, exponent: 2 },
      })
    ).toBeNull();
  });

  test("validates staff partial credit amounts strictly between 0 and remaining", () => {
    expect(
      validatePartialCreditAmount({
        amount: "250.5",
        invoiceTotal: "1000.00",
        alreadyCredited: "200.00",
      })
    ).toEqual({ ok: true, normalized: "250.50" });

    expect(
      validatePartialCreditAmount({
        amount: "800.00",
        invoiceTotal: "1000.00",
        alreadyCredited: "200.00",
      })
    ).toEqual({ ok: false, reason: "must_be_less_than_remaining" });

    expect(
      validatePartialCreditAmount({
        amount: "0",
        invoiceTotal: "1000.00",
        alreadyCredited: "0.00",
      })
    ).toEqual({ ok: false, reason: "not_positive" });

    expect(
      validatePartialCreditAmount({
        amount: "-10",
        invoiceTotal: "1000.00",
        alreadyCredited: "0.00",
      })
    ).toEqual({ ok: false, reason: "invalid_format" });
  });

  test("sums and subtracts exact decimals without floating-point drift", () => {
    const credited = sumDecimalAmounts(["100.10", "200.20", "0.05"]);
    expect(credited).toBe("300.35");
    expect(
      remainingInvoiceAmount({
        invoiceTotal: "1000.00",
        alreadyCredited: credited,
      })
    ).toBe("699.65");
  });

  test("resolves already-refunded timestamp only when all six provenance and exact-match conditions hold", () => {
    const refundAt = Temporal.Instant.from("2026-12-20T14:00:00Z");
    const validRefund = {
      refundState: "refunded" as const,
      amount: { value: 100_000, exponent: 2 },
      currency: "CZK",
      refundedAt: refundAt,
      soleRefund: {
        amountValue: 100_000,
        refundedAt: refundAt,
      },
    };

    // Plain true cases: exact full cancellation & exact partial credit (also normalizes "1000" == "1000.00")
    expect(
      resolveAlreadyRefundedAt({
        cause: "invoice_cancellation",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000",
        recordedRefund: validRefund,
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toEqual(refundAt);

    expect(
      resolveAlreadyRefundedAt({
        cause: "partial_credit",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "300.00",
        recordedRefund: {
          ...validRefund,
          amount: { value: 30_000, exponent: 2 },
          soleRefund: {
            amountValue: 30_000,
            refundedAt: refundAt,
          },
        },
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toEqual(refundAt);

    // Condition 1: refund must be finished (refundState === "refunded") and currency must match
    expect(
      resolveAlreadyRefundedAt({
        cause: "partial_credit",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: { ...validRefund, refundState: "required" },
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toBeNull();
    expect(
      resolveAlreadyRefundedAt({
        cause: "invoice_cancellation",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: { ...validRefund, currency: "EUR" },
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toBeNull();

    // Conditions 2 & 5: sole provider refund proof must be present and match current (amount, refundedAt)
    expect(
      resolveAlreadyRefundedAt({
        cause: "invoice_cancellation",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: { ...validRefund, soleRefund: null },
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toBeNull();
    // Stale sole-refund amount (e.g. previous release updated refunded_amount_value to a second refund)
    expect(
      resolveAlreadyRefundedAt({
        cause: "invoice_cancellation",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1500.00",
        recordedRefund: {
          ...validRefund,
          amount: { value: 150_000, exponent: 2 },
          soleRefund: {
            amountValue: 100_000,
            refundedAt: refundAt,
          },
        },
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toBeNull();
    // Stale sole-refund timestamp (e.g. previous release updated refunded_at without touching sole_refunded_at)
    expect(
      resolveAlreadyRefundedAt({
        cause: "invoice_cancellation",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: {
          ...validRefund,
          refundedAt: refundAt.add({ seconds: 1 }),
          soleRefund: {
            amountValue: 100_000,
            refundedAt: refundAt,
          },
        },
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toBeNull();

    // Condition 3: exact equality — neither smaller NOR larger refund matches
    expect(
      resolveAlreadyRefundedAt({
        cause: "partial_credit",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: {
          ...validRefund,
          amount: { value: 150_000, exponent: 2 },
          soleRefund: {
            amountValue: 150_000,
            refundedAt: refundAt,
          },
        },
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toBeNull();
    expect(
      resolveAlreadyRefundedAt({
        cause: "partial_credit",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: {
          ...validRefund,
          amount: { value: 50_000, exponent: 2 },
          soleRefund: {
            amountValue: 50_000,
            refundedAt: refundAt,
          },
        },
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toBeNull();

    // Condition 4: no other corrective document exists for the same payment attempt
    expect(
      resolveAlreadyRefundedAt({
        cause: "invoice_cancellation",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: validRefund,
        hasOtherCorrectiveDocumentForPaymentAttempt: true,
      })
    ).toBeNull();

    // Condition 6: customer withdrawal requires refund not earlier than withdrawal submission
    expect(
      resolveAlreadyRefundedAt({
        cause: "customer_withdrawal",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: validRefund,
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
        withdrawalSubmittedAt: refundAt.add({ seconds: 1 }),
      })
    ).toBeNull();
    expect(
      resolveAlreadyRefundedAt({
        cause: "customer_withdrawal",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: validRefund,
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
        withdrawalSubmittedAt: undefined,
      })
    ).toBeNull();
    expect(
      resolveAlreadyRefundedAt({
        cause: "customer_withdrawal",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: validRefund,
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
        withdrawalSubmittedAt: refundAt,
      })
    ).toEqual(refundAt);
    expect(
      resolveAlreadyRefundedAt({
        cause: "customer_withdrawal",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: validRefund,
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
        withdrawalSubmittedAt: refundAt.subtract({ hours: 2 }),
      })
    ).toEqual(refundAt);

    // Unpaid (nothing_due) or manual invoice (no recorded refund) -> null
    expect(
      resolveAlreadyRefundedAt({
        cause: "invoice_cancellation",
        settlement: "nothing_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: validRefund,
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toBeNull();
    expect(
      resolveAlreadyRefundedAt({
        cause: "invoice_cancellation",
        settlement: "refund_due",
        currency: "CZK",
        creditedAmount: "1000.00",
        recordedRefund: null,
        hasOtherCorrectiveDocumentForPaymentAttempt: false,
      })
    ).toBeNull();
  });

  test("validates staff corrective event dates in Prague time across year-end and bounds", () => {
    const timeZone = "Europe/Prague";
    // Issued 2026-12-20 00:30 CET = 2026-12-19T23:30:00Z
    const issuedAt = Temporal.Instant.from("2026-12-19T23:30:00Z");
    const invoiceIssuedOn = invoiceIssuedPlainDate(issuedAt, timeZone);
    expect(invoiceIssuedOn).toBe(plainDateStringSchema.make("2026-12-20"));

    const today = plainDateStringSchema.make("2027-01-04");

    // Year-end Dec 31 event recorded in January -> Prague midnight = 2026-12-30T23:00:00Z
    const yearEnd = validateStaffCorrectiveEventDate({
      eventDate: plainDateStringSchema.make("2026-12-31"),
      invoiceIssuedOn,
      today,
      timeZone,
    });
    expect(yearEnd).toEqual({
      ok: true,
      eventAt: Temporal.Instant.from("2026-12-30T23:00:00Z"),
    });

    // Same day as invoice issue date is allowed
    const sameAsInvoice = validateStaffCorrectiveEventDate({
      eventDate: plainDateStringSchema.make("2026-12-20"),
      invoiceIssuedOn,
      today,
      timeZone,
    });
    expect(sameAsInvoice.ok).toBe(true);

    // Date before invoice's Prague issue date (even though UTC date of issuedAt was Dec 19) is rejected
    expect(
      validateStaffCorrectiveEventDate({
        eventDate: plainDateStringSchema.make("2026-12-19"),
        invoiceIssuedOn,
        today,
        timeZone,
      })
    ).toEqual({ ok: false, reason: "event_date_before_invoice" });

    // Prague DST spring-forward (2026-03-29: 00:00 CET = 2026-03-28T23:00:00Z) and fall-back (2026-10-25: 00:00 CEST = 2026-10-24T22:00:00Z)
    expect(
      validateStaffCorrectiveEventDate({
        eventDate: plainDateStringSchema.make("2026-03-29"),
        invoiceIssuedOn: plainDateStringSchema.make("2026-03-01"),
        today: plainDateStringSchema.make("2026-04-01"),
        timeZone,
      })
    ).toEqual({
      ok: true,
      eventAt: Temporal.Instant.from("2026-03-28T23:00:00Z"),
    });
    expect(
      validateStaffCorrectiveEventDate({
        eventDate: plainDateStringSchema.make("2026-10-25"),
        invoiceIssuedOn: plainDateStringSchema.make("2026-10-01"),
        today: plainDateStringSchema.make("2026-11-01"),
        timeZone,
      })
    ).toEqual({
      ok: true,
      eventAt: Temporal.Instant.from("2026-10-24T22:00:00Z"),
    });

    // Future date is rejected
    expect(
      validateStaffCorrectiveEventDate({
        eventDate: plainDateStringSchema.make("2027-01-05"),
        invoiceIssuedOn,
        today,
        timeZone,
      })
    ).toEqual({ ok: false, reason: "event_date_in_future" });
  });
});
