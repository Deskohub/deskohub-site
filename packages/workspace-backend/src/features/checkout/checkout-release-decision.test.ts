import { expect, test } from "bun:test";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect } from "effect";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";
import {
  decideDiscountRelease,
  decidePassCheckoutRelease,
  decidePaymentRelease,
} from "./checkout-release-decision";

const openOffers = async <R extends object, E>(
  decision: Effect.Effect<R, E>,
  ...open: readonly PostHogFeatureFlagKey[]
) =>
  Object.entries(
    await Effect.runPromise(
      decision.pipe(Effect.provide(onlyReleased(...open)))
    )
  ).flatMap(([offer, released]) => (released ? [offer] : []));

test.each([
  ["calendar_sales", "calendarSales"],
  ["customer_discounts", "customerDiscounts"],
  ["discount_codes", "discountCodes"],
  ["referrals", "referrals"],
  ["cowork_passes", "coworkPasses"],
  ["office_page", "office"],
  ["team_table_page", "teamTable"],
  ["overnight_stays", "overnight"],
  ["qr_payments", "qrPayments"],
] as const)("%s alone releases a payment's %s", async (key, offer) => {
  expect(await openOffers(decidePaymentRelease, key)).toEqual([offer]);
});

test("offers nothing while every switch is off", async () => {
  expect(await openOffers(decidePaymentRelease)).toEqual([]);
  expect(await openOffers(decidePassCheckoutRelease)).toEqual([]);
  expect(await openOffers(decideDiscountRelease)).toEqual([]);
});

test("decides automatic renewal for a pass purchase only", async () => {
  const key = "cowork_unlimited_auto_renewal";
  expect(await openOffers(decidePassCheckoutRelease, key)).toEqual([
    "unlimitedAutoRenewal",
  ]);
  expect(await openOffers(decidePaymentRelease, key)).toEqual([]);
});
