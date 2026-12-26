import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { eq } from "drizzle-orm";
import { Data, Effect } from "effect";
import { WorkspaceTransaction } from "../../../../db/database.service";
import {
  type PaymentAttemptState,
  workspaceReservations,
} from "../../../../db/schema";
import type { PaymentAttempt } from "./payment-attempt.repository";

// The vocabulary the payment lifecycle's transitions share: how a transition
// names the payment it refused, what it returns, and the admission read each
// transition starts its locked transaction with. It lives apart from
// `PaymentLifecycleRepository` so that `PaymentTerminalTransitions` can use it
// without loading the repository's accounting dependencies.

export type PaymentLifecycleReference =
  | { readonly type: "paymentAttemptId"; readonly id: PaymentAttemptId }
  | { readonly type: "providerOrderId"; readonly id: string }
  | { readonly type: "orderId"; readonly id: OrderId }
  | {
      readonly type: "workspaceReservationId";
      readonly id: WorkspaceReservationId;
    };

export class PaymentLifecycleStateError extends Data.TaggedError(
  "PaymentLifecycleStateError"
)<{
  readonly operation: string;
  readonly paymentReference: PaymentLifecycleReference;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const publicPaymentWindowExpiredFailureCode =
  "public_payment_window_expired";
export const paymentAbandonedAfterProviderCutoffFailureCode =
  "payment_abandoned_after_provider_cutoff";
/**
 * Cleanup ended an attempt the bank neither confirmed nor refused and released
 * its hold. A payment that still arrives on it is only ever refunded, so the
 * attempt keeps this code, not the reservation, whose own code changes when
 * the release fails.
 */
export const paymentUnfinishedAtBankStepFailureCode =
  "payment_unfinished_at_bank_step";

export interface PaymentLifecycleTransition {
  readonly attempt: PaymentAttempt;
  readonly changed: boolean;
  readonly timestamp: Temporal.Instant;
  readonly settlement?: "refund_required" | "recovery_pending";
}

export type NonTerminalPaymentAttemptState = Extract<
  PaymentAttemptState,
  "created" | "pending"
>;

/**
 * The state error of a `PaymentLifecycleRepository` operation. Transitions
 * split out of the repository keep naming the repository operation they
 * serve, so callers see the same error whichever module ran it.
 */
export const lifecycleStateError = (
  operation: string,
  paymentReference: PaymentLifecycleReference,
  message: string,
  cause?: unknown
) =>
  new PaymentLifecycleStateError({
    operation: `PaymentLifecycleRepository.${operation}`,
    paymentReference,
    message,
    cause,
  });

/** Reads the reservation's customer, whose first-booking lock comes next. */
export const findPaymentReservationCustomer = Effect.fnUntraced(function* (
  operation:
    | "createPendingProviderAttempt"
    | "admitPublicAttempt"
    | "completeInternalPayment"
    | "markPaid"
    | "markTerminal",
  workspaceReservationId: WorkspaceReservationId
) {
  const { db } = yield* WorkspaceTransaction;
  const [reservationIdentity] = yield* db
    .select({
      dotyposCustomerId: workspaceReservations.dotyposCustomerId,
    })
    .from(workspaceReservations)
    .where(eq(workspaceReservations.id, workspaceReservationId))
    .limit(1);
  if (!reservationIdentity) {
    return yield* lifecycleStateError(
      operation,
      {
        type: "workspaceReservationId",
        id: workspaceReservationId,
      },
      "The payment reservation was not found."
    );
  }
  return reservationIdentity.dotyposCustomerId;
});
