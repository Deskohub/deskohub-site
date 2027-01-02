import { describe, expect, test } from "bun:test";
import {
  paymentAttemptStates,
  paymentProviders,
  paymentRefundStates,
} from "@deskohub/workspace-domain/features/checkout/payment-attempt-states";
import {
  type FioSettlementDisposition,
  fioSettlementDispositions,
} from "../../db/schema/fio-payment-settlements";
import {
  type LatePaymentRecoveryState,
  latePaymentRecoveryStates,
} from "../../db/schema/late-payment-recoveries";
import {
  type PaymentAttemptUnpaidOutcome,
  paymentAttemptUnpaidOutcomes,
} from "../../db/schema/payment-attempts";
import {
  type CancellationRefundAttemptFact,
  resolveCancellationRefundOutcome,
} from "./cancellation-refund-outcome";

const attemptFact = (
  overrides: Partial<CancellationRefundAttemptFact> = {}
): CancellationRefundAttemptFact => ({
  amountExponent: 2,
  amountValue: 45000,
  currency: "CZK",
  provider: "nexi",
  refundState: "not_required",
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
          attemptFact({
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
          attemptFact({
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

  test("falls back to follow-up for failed Nexi and cancelled/expired Fio attempts that can still settle later", () => {
    for (const [provider, state] of [
      ["nexi", "failed"],
      ["nexi", "cancelled"],
      ["nexi", "expired"],
      ["fio", "created"],
      ["fio", "pending"],
      ["fio", "failed"],
      ["fio", "cancelled"],
      ["fio", "expired"],
    ] as const) {
      expect(
        resolveCancellationRefundOutcome({
          attempts: [
            attemptFact({
              provider,
              state,
              amountValue: 29000,
              refundState: "not_required",
              unpaidOutcome: null,
            }),
          ],
          fioSettlements: [],
        })
      ).toEqual({ kind: "follow-up" });
    }
  });

  test("falls back to follow-up when a recorded refund sits alongside an unsettled previous attempt", () => {
    // Previous failed card attempt (null unpaidOutcome) could still settle late
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          attemptFact({
            provider: "nexi",
            state: "failed",
            refundState: "not_required",
            unpaidOutcome: null,
          }),
          attemptFact({
            provider: "nexi",
            state: "paid",
            refundState: "refunded",
            refundedAmountValue: 45000,
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "follow-up" });

    // Previous cancelled QR transfer could still arrive later
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          attemptFact({
            provider: "fio",
            state: "cancelled",
            refundState: "not_required",
            unpaidOutcome: null,
          }),
          attemptFact({
            provider: "nexi",
            state: "paid",
            refundState: "refunded",
            refundedAmountValue: 45000,
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "follow-up" });

    // Previous card attempt whose request was never sent cannot settle late
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          attemptFact({
            provider: "nexi",
            state: "failed",
            refundState: "not_required",
            unpaidOutcome: "request_not_sent",
          }),
          attemptFact({
            provider: "nexi",
            state: "paid",
            refundState: "refunded",
            refundedAmountValue: 45000,
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "full" });
  });

  test("reports none only when nothing was ever payable (free internal or pass-covered with no external attempts)", () => {
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          attemptFact({
            provider: "internal",
            amountValue: 0,
            state: "paid",
            refundState: "not_required",
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "none" });

    expect(
      resolveCancellationRefundOutcome({
        attempts: [],
        fioSettlements: [],
        coveredByPass: true,
      })
    ).toEqual({ kind: "none" });

    // Pass-covered booking with a payable external add-on still follows payment facts
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          attemptFact({
            provider: "nexi",
            amountValue: 5000,
            state: "paid",
            refundState: "required",
          }),
        ],
        fioSettlements: [],
        coveredByPass: true,
      })
    ).toEqual({ kind: "follow-up" });

    // Abandoned external booking was payable, so never deny a refund
    expect(
      resolveCancellationRefundOutcome({
        attempts: [
          attemptFact({
            provider: "nexi",
            state: "expired",
            refundState: "not_required",
            unpaidOutcome: "abandoned",
          }),
        ],
        fioSettlements: [],
      })
    ).toEqual({ kind: "follow-up" });
  });

  test("table-tests every provider, attempt state, refund state, and unpaid outcome", () => {
    const unpaidOutcomes: readonly (PaymentAttemptUnpaidOutcome | null)[] = [
      null,
      ...paymentAttemptUnpaidOutcomes,
    ];

    for (const provider of paymentProviders) {
      for (const state of paymentAttemptStates) {
        for (const refundState of paymentRefundStates) {
          for (const unpaidOutcome of unpaidOutcomes) {
            const amountValue = provider === "internal" ? 0 : 45000;
            const refundedAmountValue =
              refundState === "refunded" ? amountValue : null;
            const result = resolveCancellationRefundOutcome({
              attempts: [
                attemptFact({
                  provider,
                  state,
                  amountValue,
                  refundState,
                  refundedAmountValue,
                  unpaidOutcome,
                }),
              ],
              fioSettlements: [],
            });

            if (
              provider === "internal" &&
              state === "paid" &&
              refundState === "not_required"
            ) {
              expect(result).toEqual({ kind: "none" });
            } else if (
              provider !== "internal" &&
              state === "paid" &&
              refundState === "refunded"
            ) {
              expect(result).toEqual({ kind: "full" });
            } else {
              expect(result).toEqual({ kind: "follow-up" });
            }
          }
        }
      }
    }
  });

  test("table-tests every Fio settlement disposition (a new disposition fails this test)", () => {
    const expectedWithRefundedAttempt = {
      discrepancy: "follow-up",
      winner: "follow-up",
      recovery_pending: "follow-up",
      review_required: "follow-up",
      refund_required: "follow-up",
      refunded: "full",
    } satisfies Record<FioSettlementDisposition, "full" | "follow-up">;

    expect(Object.keys(expectedWithRefundedAttempt).sort()).toEqual(
      [...fioSettlementDispositions].sort()
    );

    for (const disposition of fioSettlementDispositions) {
      expect(
        resolveCancellationRefundOutcome({
          attempts: [
            attemptFact({
              provider: "fio",
              state: "paid",
              refundState: "refunded",
              refundedAmountValue: 45000,
            }),
          ],
          fioSettlements: [{ disposition }],
        }).kind
      ).toBe(expectedWithRefundedAttempt[disposition]);

      // Any Fio settlement on a free/pass booking prevents claiming "none"
      expect(
        resolveCancellationRefundOutcome({
          attempts: [
            attemptFact({
              provider: "internal",
              amountValue: 0,
              state: "paid",
              refundState: "not_required",
            }),
          ],
          fioSettlements: [{ disposition }],
        })
      ).toEqual({ kind: "follow-up" });
    }
  });

  test("table-tests every late-payment recovery state (a new state fails this test)", () => {
    const expectedWithRefundedAttempt = {
      pending: "follow-up",
      processing: "follow-up",
      recovered: "full",
      refund_required: "full",
      review_required: "follow-up",
    } satisfies Record<LatePaymentRecoveryState, "full" | "follow-up">;

    expect(Object.keys(expectedWithRefundedAttempt).sort()).toEqual(
      [...latePaymentRecoveryStates].sort()
    );

    for (const state of latePaymentRecoveryStates) {
      expect(
        resolveCancellationRefundOutcome({
          attempts: [
            attemptFact({
              provider: "nexi",
              state: "paid",
              refundState: "refunded",
              refundedAmountValue: 45000,
            }),
          ],
          fioSettlements: [],
          lateRecoveries: [{ state }],
        }).kind
      ).toBe(expectedWithRefundedAttempt[state]);

      // Any late recovery on a free/pass booking prevents claiming "none"
      expect(
        resolveCancellationRefundOutcome({
          attempts: [],
          fioSettlements: [],
          lateRecoveries: [{ state }],
          coveredByPass: true,
        })
      ).toEqual({ kind: "follow-up" });
    }
  });

  test("treats unknown future states at runtime as follow-up rather than none", () => {
    const unknownInput: Parameters<typeof resolveCancellationRefundOutcome>[0] =
      JSON.parse(
        JSON.stringify({
          attempts: [
            {
              amountExponent: 2,
              amountValue: 29000,
              currency: "CZK",
              provider: "future_provider",
              refundState: "future_refund_state",
              refundedAmountValue: null,
              state: "future_state",
              unpaidOutcome: "future_outcome",
            },
          ],
          fioSettlements: [{ disposition: "future_disposition" }],
          lateRecoveries: [{ state: "future_recovery_state" }],
        })
      );

    expect(resolveCancellationRefundOutcome(unknownInput)).toEqual({
      kind: "follow-up",
    });

    const unknownFioOnly: Parameters<
      typeof resolveCancellationRefundOutcome
    >[0] = JSON.parse(
      JSON.stringify({
        attempts: [
          attemptFact({
            provider: "fio",
            state: "paid",
            refundState: "refunded",
            refundedAmountValue: 45000,
          }),
        ],
        fioSettlements: [{ disposition: "future_disposition" }],
      })
    );

    expect(resolveCancellationRefundOutcome(unknownFioOnly)).toEqual({
      kind: "follow-up",
    });
  });
});
