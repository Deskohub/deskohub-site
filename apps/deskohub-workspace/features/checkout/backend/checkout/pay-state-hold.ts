import { loadPayStateHoldExpiryWith } from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-hold";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect } from "effect";

export {
  getPayStateHoldExpiresAt,
  withPayStateHoldExpiry,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/pay-state-hold-deadline";

import { PayState, type SignedPayState } from "./pay-state";

export const loadPayStateHoldExpiry = Effect.fnUntraced(function* (
  state: SignedPayState
) {
  const reservations = yield* WorkspaceReservationRepository;
  return yield* loadPayStateHoldExpiryWith(state, reservations.findById);
});

/** Opens a Pay state token with its hold deadline. */
export const openPayStateWithHoldExpiry = Effect.fn("payState.openHeld")(
  (token: string) =>
    PayState.open(token).pipe(Effect.flatMap(loadPayStateHoldExpiry))
);
