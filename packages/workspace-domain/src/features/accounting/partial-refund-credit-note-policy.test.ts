import { describe, expect, test } from "bun:test";
import {
  moneyToDecimalString,
  remainingInvoiceAmount,
  resolveSuggestedPartialCreditAmount,
  resolveWithdrawalCreditNoteScope,
  sumDecimalAmounts,
  validatePartialCreditAmount,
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
});
