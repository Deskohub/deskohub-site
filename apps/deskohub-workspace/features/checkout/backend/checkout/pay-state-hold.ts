import { withPayStateHoldExpiry } from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-hold-deadline";
import { Effect } from "effect";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";

export {
  getPayStateHoldExpiresAt,
  toPayStateHoldExpiresAt,
  withPayStateHoldExpiry,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-hold-deadline";

import { CheckoutUnavailableError } from "./checkout-unavailable";
import {
  PayState,
  type PayStateWithHoldExpiry,
  type SignedPayState,
} from "./pay-state";

/**
 * `withPayStateHoldExpiry` for a caller that hasn't loaded the reservation:
 * it reads the stored deadline only when the state was signed without one.
 */
export const loadPayStateHoldExpiry = Effect.fn("payState.loadHoldExpiry")(
  function* (state: SignedPayState) {
    const { holdExpiresAt } = state;
    if (holdExpiresAt !== undefined) {
      const held: PayStateWithHoldExpiry = { ...state, holdExpiresAt };
      return held;
    }

    const reservations = yield* WorkspaceReservationRepository;
    const reservation = yield* reservations.findById(state.orderId);
    if (!reservation) {
      return yield* new CheckoutUnavailableError({
        orderId: state.orderId,
        reason: "missing_reservation",
        restartKind: state.reservation.kind,
      });
    }
    const { reservationHoldExpiresAt } = reservation;
    if (reservationHoldExpiresAt === null) {
      return yield* new CheckoutUnavailableError({
        orderId: state.orderId,
        reason: "not_held",
        restartKind: state.reservation.kind,
      });
    }
    return withPayStateHoldExpiry(state, { reservationHoldExpiresAt });
  }
);

/** Opens a Pay state token with its hold deadline. */
export const openPayStateWithHoldExpiry = Effect.fn("payState.openHeld")(
  (token: string) =>
    PayState.open(token).pipe(Effect.flatMap(loadPayStateHoldExpiry))
);
