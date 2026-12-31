import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { Effect, Layer } from "effect";
import type { PaymentState } from "@/db/schema";
import { testLinkedAccount } from "@/features/account/backend/account-operations.test-utils";
import {
  peeking,
  testPeekedStandings,
} from "@/features/account/backend/current-customer-account.test-utils";
import type { CheckoutStatusKind } from "@/features/checkout/checkout-status-kind";
import type { IReferralService } from "@/features/referrals/referral.service";
import { ReferralServiceMock } from "@/features/referrals/referral.service.mock";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";

mock.module("server-only", () => ({}));

const booker = testLinkedAccount.dotyposCustomerId;

const runSettlement = async (
  status: CheckoutStatusKind,
  options: {
    readonly cookie?: string;
    readonly settled?: boolean;
    readonly writable?: boolean;
    readonly paymentStatus?: PaymentState;
  } = {}
) => {
  const cookie = {
    value: Object.hasOwn(options, "cookie") ? options.cookie : "RFL12345",
  };
  const checks: { readonly dotyposCustomerId: string }[] = [];
  const hasSettledReferral = mock<IReferralService["hasSettledReferral"]>(
    ({ dotyposCustomerId }) =>
      Effect.sync(() => {
        checks.push({ dotyposCustomerId });
        return options.settled ?? true;
      })
  );
  const { isRememberedReferralSettledByStatus } = await import(
    "./checkout-status-referral-code-settlement"
  );
  const settled = await Effect.runPromise(
    isRememberedReferralSettledByStatus(status, options.paymentStatus).pipe(
      Effect.provide(
        RememberedReferral.inMemory(cookie, {
          writable: options.writable,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              ReferralReleaseGate.fromDecision(true),
              ReferralServiceMock({ hasSettledReferral }),
              peeking(testPeekedStandings.linked)
            )
          )
        )
      )
    )
  );
  return { settled, cookie: cookie.value, checks, hasSettledReferral };
};

describe("isRememberedReferralSettledByStatus", () => {
  test.each(["paid", "pending"] as const)(
    "keeps the payment outcome of a cancelled reservation (%s)",
    async (paymentStatus) => {
      const { settled } = await runSettlement("reservation_cancelled", {
        paymentStatus,
      });
      expect(settled).toBe(paymentStatus === "paid");
    }
  );

  test.each([
    "paid_waiting_fulfillment",
    "paid_fulfillment_delayed",
    "paid_awaiting_delivery",
    "paid_delivery_delayed",
    "fulfilled",
    "fulfillment_failed",
  ] as const)("settles for a paid status: %s", async (status) => {
    const result = await runSettlement(status, { settled: true });

    expect(result.settled).toBe(true);
    expect(result.checks).toEqual([{ dotyposCustomerId: booker }]);
  });

  test.each([
    "not_found",
    "created",
    "pending",
    "payment_pending_delayed",
    "payment_failed",
    "cancelled",
    "expired",
    "late_payment_checking",
    "late_payment_refund",
    "late_payment_review",
  ] as const)(
    "does not check settlement for unpaid status: %s",
    async (status) => {
      const result = await runSettlement(status);

      expect(result.settled).toBe(false);
      expect(result.checks).toEqual([]);
    }
  );

  test("returns false without a remembered code and skips the settlement check", async () => {
    const result = await runSettlement("fulfilled", { cookie: undefined });

    expect(result.settled).toBe(false);
    expect(result.checks).toEqual([]);
  });

  test("keeps the booker's code when a paid booking for a friend leaves the booker unsettled", async () => {
    const result = await runSettlement("fulfilled", {
      cookie: "RFL12345",
      settled: false,
    });

    expect(result.settled).toBe(false);
    expect(result.checks).toEqual([{ dotyposCustomerId: booker }]);
    expect(result.cookie).toBe("RFL12345");
  });

  test("does not write while checking a paid status when cookies are not writable", async () => {
    const result = await runSettlement("fulfilled", {
      cookie: "RFL12345",
      settled: true,
      writable: false,
    });

    expect(result.settled).toBe(true);
    expect(result.cookie).toBe("RFL12345");
  });
});

test("CheckoutStatusReferralCodeSettlement returns null for an unpaid status", async () => {
  const { CheckoutStatusReferralCodeSettlement } = await import(
    "./checkout-status-referral-code-settlement"
  );

  expect(
    await CheckoutStatusReferralCodeSettlement({ status: "pending" })
  ).toBeNull();
});

test("the browser only forgets a remembered code after the installed API confirms a paid settlement", async () => {
  const { CheckoutStatusReferralCodeSettlement } = await import(
    "./checkout-status-referral-code-settlement"
  );
  const { ForgetRememberedReferralCode } = await import(
    "@/features/referrals/forget-remembered-referral-code"
  );
  for (const status of ["pending", "not_found"] as const) {
    expect(
      await CheckoutStatusReferralCodeSettlement({
        status,
        settledByBackend: true,
      })
    ).toBeNull();
  }
  expect(
    await CheckoutStatusReferralCodeSettlement({
      status: "fulfilled",
      settledByBackend: false,
    })
  ).toBeNull();
  const settled = await CheckoutStatusReferralCodeSettlement({
    status: "fulfilled",
    settledByBackend: true,
  });
  expect(settled?.type).toBe(ForgetRememberedReferralCode);
});
