import {
  applyDiscountCodeToPayState as applyCode,
  DiscountCodeCheckoutContext,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-discount-code";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect } from "effect";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { getCalendarActionDeadline } from "@/shared/backend/calendar-action-deadline";
import type { DeploymentEnvironment } from "@/shared/deployment/deployment-stage";
import { loadPayStateHoldExpiry } from "./pay-state-hold";

export {
  type ApplyDiscountCodeResult,
  type ClearDiscountCodeResult,
  clearDiscountCodeFromPayState,
  type DiscountCodeChangeUnavailable,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-discount-code";

export const applyDiscountCodeToPayState = Effect.fnUntraced(function* (
  input: Parameters<typeof applyCode>[0]
) {
  const remembered = yield* RememberedReferral;
  const reservations = yield* WorkspaceReservationRepository;
  return yield* applyCode(input).pipe(
    Effect.provideService(DiscountCodeCheckoutContext, {
      rememberReferral: (code) =>
        remembered
          .remember(code)
          .pipe(
            Effect.catchTag("RememberedReferralError", () =>
              Effect.logWarning("Accepted referral code was not remembered")
            )
          ),
      loadPayStateHoldExpiry: (state) =>
        loadPayStateHoldExpiry(state).pipe(
          Effect.provideService(WorkspaceReservationRepository, reservations)
        ),
    })
  );
});

/**
 * Entering or removing a discount code affirms the displayed discounts,
 * awaiting one Google Calendar load between its live payable-reservation
 * guards.
 */
export const getDiscountCodeChangeDeadline = (
  deploymentEnvironment: DeploymentEnvironment
) => getCalendarActionDeadline(deploymentEnvironment, 1);
