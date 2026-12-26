import { Effect, Layer } from "effect";
import { decideDiscountReleaseGates } from "../discounts/discount-release-decision";
import { WorkspaceFeatureFlagService } from "../feature-flags/backend/workspace-feature-flag.service";
import { OfficeReleaseGate } from "../office/backend/office-release-gate";
import { OfficeReleaseGateForRun } from "../office/backend/office-release-gate-run";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "../passes/backend/cowork-passes-release-gate";
import {
  CoworkUnlimitedAutoRenewalReleaseGate,
  CoworkUnlimitedAutoRenewalReleaseGateForRun,
} from "../passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { ReferralReleaseGateForRun } from "../referrals/referral-release-gate-run";
import { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import { OvernightStayReleaseGateForRun } from "../reservation/backend/overnight-stay-release-gate-run";
import { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";
import { TeamTableReleaseGateForRun } from "../team-table/backend/team-table-release-gate-run";
import { QrPaymentsReleaseGate } from "./backend/checkout/qr-payments-release-gate";
import { QrPaymentsReleaseGateForRun } from "./backend/checkout/qr-payments-release-gate-run";

/*
 * What a checkout step may offer, decided from the release switches once
 * before the step runs. The step's services take these values, so none of
 * them evaluates a switch again. Each switch fails closed by its own gate's
 * policy: one that can't be decided never closes the others.
 */

const discountsAndReferrals = Effect.gen(function* () {
  const discounts = yield* decideDiscountReleaseGates;
  return { ...discounts, referrals: yield* ReferralReleaseGate.isOpen };
});

const checkoutOffers = Effect.gen(function* () {
  return {
    ...(yield* discountsAndReferrals),
    coworkPasses: yield* CoworkPassesReleaseGate.isOpen,
    office: yield* OfficeReleaseGate.isOpen,
    teamTable: yield* TeamTableReleaseGate.isOpen,
    overnight: yield* OvernightStayReleaseGate.isOpen,
  };
});

const discountGates = Layer.merge(
  WorkspaceFeatureFlagService.Default,
  ReferralReleaseGateForRun
);

const checkoutGates = Layer.mergeAll(
  discountGates,
  CoworkPassesReleaseGateForRun,
  OfficeReleaseGateForRun,
  TeamTableReleaseGateForRun,
  OvernightStayReleaseGateForRun
);

/** What may lower a price: discounts and referrals. */
export const decideDiscountRelease = discountsAndReferrals.pipe(
  Effect.provide(discountGates)
);

/** What a pass purchase may offer, and whether it may renew by itself. */
export const decidePassCheckoutRelease = Effect.gen(function* () {
  return {
    ...(yield* discountsAndReferrals),
    coworkPasses: yield* CoworkPassesReleaseGate.isOpen,
    unlimitedAutoRenewal: yield* CoworkUnlimitedAutoRenewalReleaseGate.isOpen,
  };
}).pipe(
  Effect.provide(
    Layer.mergeAll(
      discountGates,
      CoworkPassesReleaseGateForRun,
      CoworkUnlimitedAutoRenewalReleaseGateForRun
    )
  )
);

/** What a booking or a payment retry may offer. */
export const decideCheckoutRelease = checkoutOffers.pipe(
  Effect.provide(checkoutGates)
);

/** What a reservation payment may offer, and whether by QR bank transfer. */
export const decidePaymentRelease = Effect.gen(function* () {
  return {
    ...(yield* checkoutOffers),
    qrPayments: yield* QrPaymentsReleaseGate.isOpen,
  };
}).pipe(
  Effect.provide(Layer.merge(checkoutGates, QrPaymentsReleaseGateForRun))
);

export type CheckoutRelease = Effect.Success<typeof decideCheckoutRelease>;
export type PassCheckoutRelease = Effect.Success<
  typeof decidePassCheckoutRelease
>;
export type PaymentRelease = Effect.Success<typeof decidePaymentRelease>;
