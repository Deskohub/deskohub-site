import { Effect } from "effect";
import { CheckoutUnavailableError } from "./checkout-unavailable";
import type { PayStateWithHoldExpiry, SignedPayState } from "./pay-state";
import { withPayStateHoldExpiry } from "./pay-state-hold-deadline";

/**
 * `withPayStateHoldExpiry` for a caller that hasn't loaded the reservation:
 * it reads the stored deadline only when the state was signed without one.
 */
export const loadPayStateHoldExpiryWith = Effect.fn("payState.loadHoldExpiry")(
  function* <E, R>(
    state: SignedPayState,
    findReservation: (
      orderId: SignedPayState["orderId"]
    ) => Effect.Effect<
      | { readonly reservationHoldExpiresAt: Temporal.Instant | null }
      | undefined,
      E,
      R
    >
  ) {
    const { holdExpiresAt } = state;
    if (holdExpiresAt !== undefined) {
      const held: PayStateWithHoldExpiry = { ...state, holdExpiresAt };
      return held;
    }

    const reservation = yield* findReservation(state.orderId);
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
