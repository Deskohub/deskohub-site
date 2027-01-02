import { describe, expect, test } from "bun:test";
import {
  type CancellationRefundAttemptFact,
  resolveCancellationRefundOutcome,
} from "./cancellation-refund-outcome";

const paidAttempt = (
  overrides: Partial<CancellationRefundAttemptFact> = {}
): CancellationRefundAttemptFact => ({
  amountExponent: 2,
  amountValue: 45000,
  currency: "CZK",
  provider: "nexi",
  refundState: "required",
  refundedAmountValue: null,
  state: "paid",
  unpaidOutcome: null,
  ...overrides,
});

describe("resolveCancellationRefundOutcome", () => {
  test("reports full refund when every paid external attempt is recorded refunded in full", () => {
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          paidAttempt({
            refundState: "refunded",
            refundedAmountValue: 45000,
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "full" });
  });

  test("reports partial refund with amount when recorded refunded amount is less than paid", () => {
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          paidAttempt({
            refundState: "refunded",
            refundedAmountValue: 20000,
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({
      kind: "partial",
      amount: { value: 20000, exponent: 2, currency: "CZK" },
    });
  });

  test("falls back to follow-up when refund is pending, partially progressed below target, or unrecorded", () => {
    expect(
      resolveCancellationRefundOutcome({
        attempts: [paidAttempt({ refundState: "required" })],
        fioSettlements: [],
      })
    ).toEqual({ kind: "follow-up" });

    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          paidAttempt({
            refundState: "required",
            refundedAmountValue: 20000,
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "follow-up" });

    expect(
      resolveCancellationRefundOutcome({
        attempts: [paidAttempt({ refundState: "not_required" })],
        fioSettlements: [],
      })
    ).toEqual({ kind: "follow-up" });
  });

  test("falls back to follow-up if another paid attempt or Fio transfer is still pending refund", () => {
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          paidAttempt({ refundState: "refunded", refundedAmountValue: 45000 }),
          paidAttempt({ refundState: "required" }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "follow-up" });

    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          paidAttempt({
            provider: "fio",
            refundState: "refunded",
            refundedAmountValue: 45000,
          }),
        ],
        fioSettlements: [{ disposition: "refund_required" }],
      })
    ).toEqual({ kind: "follow-up" });

    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          paidAttempt({
            provider: "fio",
            refundState: "refunded",
            refundedAmountValue: 45000,
          }),
        ],
        fioSettlements: [{ disposition: "discrepancy" }],
      })
    ).toEqual({ kind: "follow-up" });
  });

  test("reports none when stored attempts show zero-total internal or cleanly abandoned unpaid booking", () => {
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          paidAttempt({
            provider: "internal",
            amountValue: 0,
            refundState: "not_required",
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "none" });

    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          paidAttempt({
            state: "expired",
            refundState: "not_required",
            unpaidOutcome: "abandoned",
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "none" });
  });

  test("falls back to follow-up when no attempts exist or an unpaid bank step is unfinished", () => {
    expect(
      resolveCancellationRefundOutcome({
        attempts: [],
        fioSettlements: [],
      })
    ).toEqual({ kind: "follow-up" });

    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          paidAttempt({
            state: "expired",
            refundState: "not_required",
            unpaidOutcome: "bank_step_unfinished",
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "follow-up" });
  });
});
