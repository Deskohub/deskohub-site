import {
  type Instant,
  instantStringSchema,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import type { SignedPayState } from "./pay-state";

/** A reservation's stored hold deadline. */
type StoredHoldDeadline = {
  readonly reservationHoldExpiresAt: Temporal.Instant;
};

/** A stored hold deadline as the Pay state signs it. */
export const toPayStateHoldExpiresAt = (
  reservationHoldExpiresAt: Temporal.Instant
): Instant =>
  instantStringSchema.make(
    temporalInstantToIsoString(reservationHoldExpiresAt)
  );

/**
 * The hold deadline an opened Pay state carries forward: its signed claim, or
 * for a state signed before the claim existed, its reservation's stored
 * deadline. Never the token's own expiry.
 */
export const getPayStateHoldExpiresAt = (
  state: Pick<SignedPayState, "holdExpiresAt">,
  reservation: StoredHoldDeadline
): Instant =>
  state.holdExpiresAt ??
  toPayStateHoldExpiresAt(reservation.reservationHoldExpiresAt);

/** `state` with the hold deadline `getPayStateHoldExpiresAt` gives it. */
export const withPayStateHoldExpiry = <State extends SignedPayState>(
  state: State,
  reservation: StoredHoldDeadline
): State & { readonly holdExpiresAt: Instant } => ({
  ...state,
  holdExpiresAt: getPayStateHoldExpiresAt(state, reservation),
});
