import type {
  CheckoutSummary,
  CheckoutSummaryChangedKeys,
} from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import type {
  CanonicalPromotionCode,
  DiscountId,
} from "@deskohub/workspace-domain/features/discounts/contracts";
import {
  getEarlyPerformanceRequestRequiredAt,
  isEarlyPerformanceRequestRequired,
} from "@deskohub/workspace-domain/features/legal/early-performance";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { InviteeEmail } from "@deskohub/workspace-domain/features/reservation-invitees/invitee-email";
import {
  type Instant,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { PayState, type PayStateWithHoldExpiry } from "./pay-state";

/**
 * What a client shows for one signed Pay state: the order, its summary, a
 * pending price review, and whether submitting it needs the early-performance
 * request. The Pay page computes the same facts from the same state.
 */
export type PayStateCheckoutView = {
  readonly orderId: WorkspaceReservationId;
  /** The instant the Pay state token stops being accepted. */
  readonly expiresAt: string;
  /** The instant the reservation hold ends; reissuing the token keeps it. */
  readonly holdExpiresAt: Instant;
  readonly summary: CheckoutSummary;
  /** The entered code the price includes, with its summary discount's id. */
  readonly appliedDiscountCode?: {
    readonly code: CanonicalPromotionCode;
    readonly discountId: DiscountId;
  };
  /** Set while the customer still has to accept a price change. */
  readonly changedKeys: CheckoutSummaryChangedKeys | undefined;
  readonly earlyPerformanceConsent: {
    readonly required: boolean;
    /** From this instant on, submitting needs the early-performance request. */
    readonly requiredFrom: string;
  };
  /**
   * Who is coming to an office booked with a people list; absent for any
   * other order. Read from the order's invitee rows, since the Pay state
   * never carries an invitee's address.
   */
  readonly people?: CheckoutReservationPeople;
};

/** Who is coming to an office order under review: the contact and invitees. */
export type CheckoutReservationPeople = {
  readonly contactAttends: boolean;
  readonly invitees: ReadonlyArray<InviteeEmail>;
};

export const getPayStateCheckoutView = (
  state: PayStateWithHoldExpiry,
  now: Temporal.Instant
): PayStateCheckoutView => ({
  orderId: state.orderId,
  expiresAt: PayState.expiresAt(state),
  holdExpiresAt: state.holdExpiresAt,
  summary: PayState.summary(state),
  ...(state.submittedCode !== undefined && {
    appliedDiscountCode: {
      code: state.submittedCode,
      discountId: state.submittedCodeDiscountId,
    },
  }),
  changedKeys: state.changedKeys,
  earlyPerformanceConsent: {
    required: isEarlyPerformanceRequestRequired({
      reservation: state.reservation,
      contractAt: now,
    }),
    requiredFrom: temporalInstantToIsoString(
      getEarlyPerformanceRequestRequiredAt(state.reservation)
    ),
  },
});
