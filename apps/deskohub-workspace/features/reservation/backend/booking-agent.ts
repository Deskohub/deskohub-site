import "server-only";
import {
  deriveAgentCheckoutAttemptId,
  digestAgentCheckout,
} from "@deskohub/workspace-backend/features/reservation/backend/booking-agent";
import {
  type AgentSelectionKey,
  agentSelectionKeySchema,
} from "@deskohub/workspace-domain/features/reservation/agent-selection-key";
import type { CustomerAgentGrant } from "@/features/account";
import {
  type CheckoutAttemptId,
  type CheckoutSessionId,
  checkoutSessionIdSchema,
} from "@/features/checkout/checkout-identifiers";
import type { OrderId } from "@/features/order";
import type { SelectedReservation } from "./booking-selection";

export {
  AgentBookingPaymentInProgressError,
  type AgentSelectionKey,
  agentSelectionKeySchema,
  BookingAgent,
  deriveAgentCheckoutAttemptId,
} from "@deskohub/workspace-backend/features/reservation/backend/booking-agent";

/**
 * The checkout IDs of an agent's booking, derived instead of generated so a
 * repeated call reuses the checkout's idempotency and supersession.
 *
 * The session is one per account and agent client: a new selection
 * supersedes the client's previous hold, in this session or one the booking
 * operation rotated into, so it leaves no earlier unpaid hold open. The
 * selection key names the request, one per session and selection, with no
 * time component: the booking operation finds the request's latest
 * reservation by it and continues from there, so an identical repeat reuses a
 * live hold at any time and a repeat after the reservation ended starts a new
 * one. The attempt is the request's first; the booking operation moves to a
 * later attempt once the request has reservations.
 */
export const deriveAgentCheckoutIdentifiers = ({
  grant,
  reservation,
  entryPackId,
}: {
  readonly grant: CustomerAgentGrant;
  readonly reservation: SelectedReservation;
  readonly entryPackId?: OrderId;
}): {
  readonly checkoutSessionId: CheckoutSessionId;
  readonly checkoutAttemptId: CheckoutAttemptId;
  readonly selectionKey: AgentSelectionKey;
} => {
  const checkoutSessionId = checkoutSessionIdSchema.make(
    digestAgentCheckout("session", grant.accountId, grant.clientId)
  );
  const selectionKey = agentSelectionKeySchema.make(
    digestAgentCheckout(
      "selection",
      checkoutSessionId,
      JSON.stringify(reservation),
      ...(entryPackId ? [entryPackId] : [])
    )
  );

  return {
    checkoutSessionId,
    checkoutAttemptId: deriveAgentCheckoutAttemptId(selectionKey),
    selectionKey,
  };
};
