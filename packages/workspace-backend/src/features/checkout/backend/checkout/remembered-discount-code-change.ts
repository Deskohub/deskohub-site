import type { DeploymentEnvironment } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { Effect } from "effect";
import { getCalendarActionDeadline } from "../../../../shared/backend/calendar-action-deadline";
import { RememberedReferral } from "../../../referrals/remembered-referral.service";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";
import {
  applyDiscountCodeToPayState as applyCode,
  DiscountCodeCheckoutContext,
} from "./pay-state-discount-code";
import { loadPayStateHoldExpiry } from "./pay-state-hold";

export const applyDiscountCodeToPayState = Effect.fnUntraced(function* (
  input: Parameters<typeof applyCode>[0]
) {
  const remembered = yield* RememberedReferral;
  const reservations = yield* WorkspaceReservationRepository;
  return yield* applyCode(input).pipe(
    Effect.provideService(DiscountCodeCheckoutContext, {
      rememberReferral: (code) =>
        remembered.remember(code).pipe(
          Effect.catchTag("RememberedReferralError", (cause) =>
            Effect.logWarning("Accepted referral code was not remembered", {
              cause,
            })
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
