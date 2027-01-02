import "@/shared/polyfills/temporal";

import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";
import { hostedCheckoutRow } from "../cases/checkout.test-utils";
import { tryWorkspaceE2ESync } from "../errors";
import { assertRetiredRejectedAttempt } from "./lifecycle-fixtures";
import { findNexiSandboxFailure } from "./nexi-sandbox-failure";

const now = Temporal.Instant.from("2026-12-28T10:15:00Z");

const retiredRow = () => {
  const base = hostedCheckoutRow("attempt-1", "nexi-order-1");
  return {
    ...base,
    payment_attempt_state: "failed" as const,
    payment_state: "failed" as const,
    reservation_hold_expires_at: Temporal.Instant.from("2026-12-28T10:20:00Z"),
    reservation_state: "held" as const,
  };
};

describe("assertRetiredRejectedAttempt", () => {
  test("accepts a retired unpaid attempt on a held reservation", () => {
    const row = retiredRow();
    expect(
      assertRetiredRejectedAttempt(row, row.payment_attempt_id, { now })
    ).toBe(row);
  });

  test("reports an expired 10-minute reservation hold clearly and not as a Nexi sandbox failure", async () => {
    for (const expired of [
      {
        ...retiredRow(),
        payment_attempt_state: "expired" as const,
        payment_state: "expired" as const,
        reservation_hold_expired_at: Temporal.Instant.from(
          "2026-12-28T10:14:30Z"
        ),
        reservation_hold_expires_at: Temporal.Instant.from(
          "2026-12-28T10:14:00Z"
        ),
        reservation_state: "cancelled" as const,
      },
      {
        ...retiredRow(),
        reservation_hold_expired_at: null,
        reservation_hold_expires_at: Temporal.Instant.from(
          "2026-12-28T10:15:00Z"
        ),
        reservation_state: "hold_expired" as const,
      },
    ]) {
      const exit = await Effect.runPromiseExit(
        tryWorkspaceE2ESync("assert rejected payment attempt retired", () =>
          assertRetiredRejectedAttempt(expired, expired.payment_attempt_id, {
            now,
          })
        )
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const error = Exit.isFailure(exit)
        ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
        : undefined;
      expect(error?.message).toContain(
        `reservation hold expired before the payment could restart (reservation_state=${expired.reservation_state})`
      );
      expect(findNexiSandboxFailure(error)).toBeUndefined();
    }
  });

  test("distinguishes a hold dropped before its deadline from hold expiry", () => {
    for (const row of [
      {
        ...retiredRow(),
        reservation_hold_expired_at: null,
        reservation_hold_expires_at: Temporal.Instant.from(
          "2026-12-28T10:20:00Z"
        ),
        reservation_state: "cancelled" as const,
      },
      {
        ...retiredRow(),
        reservation_cancelled_at: Temporal.Instant.from("2026-12-28T10:12:00Z"),
        reservation_hold_expired_at: null,
        reservation_hold_expires_at: Temporal.Instant.from(
          "2026-12-28T10:14:00Z"
        ),
        reservation_state: "cancelled" as const,
      },
    ]) {
      expect(() =>
        assertRetiredRejectedAttempt(row, row.payment_attempt_id, { now })
      ).toThrow(
        "reservation hold ended before its deadline while restarting payment (reservation_state=cancelled)"
      );
    }
  });
});
