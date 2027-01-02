import { isPaidBooking } from "@deskohub/workspace-backend/features/reservation/backend/reservation-supersession";
import { Effect, Layer } from "effect";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import type { CheckoutUnavailableError } from "./checkout-unavailable";
import { PayState, type SignedPayState } from "./pay-state";
import { withPayStateHoldExpiry } from "./pay-state-hold";
import {
  PayableCheckout,
  type PayableCheckoutReadError,
  type PayableReservation,
} from "./payable-checkout.service";

/**
 * A `PayableCheckout` that opens real Pay-state tokens with the test key ring
 * and answers payability with `confirm`: the reservation it returns is
 * payable, and its failure is the checkout's. Each `open`, `reconfirm` and
 * `findOwnBooking` calls `confirm` once.
 */
export const PayableCheckoutMock = (
  confirm: (
    state: SignedPayState
  ) => Effect.Effect<
    PayableReservation,
    CheckoutUnavailableError | PayableCheckoutReadError
  >
) =>
  Layer.effect(
    PayableCheckout,
    Effect.gen(function* () {
      const provideSealedStateKeys = Effect.provideService(
        SealedStateKeys,
        yield* SealedStateKeys
      );
      const reconfirm = (state: SignedPayState) =>
        confirm(state).pipe(
          Effect.map((reservation) => ({
            kind: "reservation" as const,
            state: withPayStateHoldExpiry(state, reservation),
            reservation,
          }))
        );
      return PayableCheckout.of({
        open: ({ payStateToken, page }) =>
          PayState.open(payStateToken, page).pipe(
            provideSealedStateKeys,
            Effect.flatMap(reconfirm)
          ),
        reconfirm,
        findOwnBooking: (state) =>
          confirm(state).pipe(
            Effect.map((reservation) => ({
              dotyposReservationId: reservation.dotyposReservationId,
              isPaid: isPaidBooking(reservation),
            })),
            Effect.catchTag("CheckoutUnavailableError", () => Effect.undefined)
          ),
      });
    })
  );
