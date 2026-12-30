import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { reservationIdForOrder } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { and, eq } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import {
  type PaymentAttemptUnpaidOutcome,
  workspaceReservations,
} from "../../../../db/schema";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";
import type { DiscountClaimError } from "../../../discounts/errors";
import { PromotionClaims } from "../../../discounts/promotion-claims";
import { releaseReservedEntryPackClaim } from "../../../passes/backend/entry-pack-redemption";
import { ReferralInvitationLedger } from "../../../referrals/referral-invitation-ledger";
import {
  explainedFailureColumns,
  holdOutcomeColumns,
} from "../../../reservation/backend/hold-outcome";
import { toPaymentAttempt } from "./payment-attempt.repository";
import { markPaymentAttemptTerminal } from "./payment-attempt-writes";
import {
  findPaymentReservationCustomer,
  lifecycleStateError,
  type NonTerminalPaymentAttemptState,
  type PaymentLifecycleStateError,
  type PaymentLifecycleTransition,
} from "./payment-lifecycle-state";

/** Cleanup ended the attempt: the hold release that follows frees the Entry pack claim. */
const isEndedByHoldCleanup = (
  outcome: PaymentAttemptUnpaidOutcome | null | undefined
) => outcome === "abandoned" || outcome === "bank_step_unfinished";

export interface IPaymentTerminalTransitions {
  /**
   * Ends an unpaid attempt and its held reservation's payment as failed,
   * cancelled or expired, and releases the attempt's discount-code, voucher
   * and referral invitation claims. Repeating the same terminal state is a
   * no-op that reports `changed: false`; any other attempt or reservation
   * state fails with `PaymentLifecycleStateError`.
   */
  readonly markTerminal: (input: {
    readonly id: PaymentAttemptId;
    readonly orderId: OrderId;
    readonly state: "failed" | "cancelled" | "expired";
    readonly failureCode: string;
    readonly unpaidOutcome?: PaymentAttemptUnpaidOutcome | null;
    readonly webhookEventId?: string;
    readonly providerOperationId?: string;
    readonly providerStatus?: string;
    /**
     * Non-terminal attempt states the transition may start from; defaults to
     * both. Pass `["created"]` to end an attempt only while no provider
     * session has been attached to it.
     */
    readonly fromAttemptStates?: readonly NonTerminalPaymentAttemptState[];
    /** Reject an already-terminal attempt without updating it. */
    readonly requireTransition?: boolean;
  }) => Effect.Effect<
    PaymentLifecycleTransition,
    DatabaseQueryError | DiscountClaimError | PaymentLifecycleStateError
  >;
}

/**
 * The payment lifecycle's terminal transition as its own module, so the
 * interface needs nothing but the Workspace database: no accounting storage
 * and no application environment. `PaymentLifecycleRepository` composes it
 * behind its own `markTerminal`, and the E2E sandbox restart runs it directly
 * against the preview database.
 */
export class PaymentTerminalTransitions extends Context.Service<
  PaymentTerminalTransitions,
  IPaymentTerminalTransitions
>()("@deskohub-workspace/checkout/PaymentTerminalTransitions") {
  static Default: Layer.Layer<
    PaymentTerminalTransitions,
    never,
    WorkspaceDatabase
  > = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;

      const markTerminal = Effect.fn("PaymentTerminalTransitions.markTerminal")(
        function* (
          input: Parameters<IPaymentTerminalTransitions["markTerminal"]>[0]
        ) {
          const workspaceReservationId = reservationIdForOrder(input.orderId);
          const terminalAt = Temporal.Now.instant();
          const fromAttemptStates = input.fromAttemptStates ?? [
            "created",
            "pending",
          ];

          return yield* transaction(
            Effect.gen(function* () {
              const dotyposCustomerId = yield* findPaymentReservationCustomer(
                "markTerminal",
                workspaceReservationId
              );
              yield* ReferralInvitationLedger.lockFirstBooking({
                dotyposCustomerId,
                records: "nothing",
              });

              const attempt = yield* markPaymentAttemptTerminal({
                ...input,
                fromAttemptStates,
                terminalAt,
              });

              if (!attempt) {
                return yield* lifecycleStateError(
                  "markTerminal",
                  { type: "paymentAttemptId", id: input.id },
                  "Only a non-terminal or matching terminal attempt can mark a reservation terminal."
                );
              }

              const [reservation] = yield* db
                .update(workspaceReservations)
                .set({
                  paymentState: input.state,
                  ...(input.unpaidOutcome === "abandoned"
                    ? holdOutcomeColumns("payment_abandoned")
                    : explainedFailureColumns(input.failureCode)),
                  updatedAt: terminalAt,
                })
                .where(
                  and(
                    eq(workspaceReservations.id, workspaceReservationId),
                    eq(workspaceReservations.reservationState, "held"),
                    eq(workspaceReservations.paymentState, "pending"),
                    eq(workspaceReservations.activePaymentAttemptId, input.id)
                  )
                )
                .returning({ updatedAt: workspaceReservations.updatedAt });

              if (reservation) {
                if (!isEndedByHoldCleanup(input.unpaidOutcome)) {
                  yield* releaseReservedEntryPackClaim(workspaceReservationId);
                }
                yield* PromotionClaims.release({
                  paymentAttemptId: input.id,
                  releasedAt: terminalAt,
                  releaseReason: input.failureCode,
                });
                yield* ReferralInvitationLedger.release({
                  paymentAttemptId: input.id,
                  releasedAt: terminalAt,
                  releaseReason: input.failureCode,
                });
                return {
                  attempt: toPaymentAttempt(attempt),
                  changed: true,
                  timestamp: reservation.updatedAt,
                };
              }

              const [consistent] = yield* db
                .select({ updatedAt: workspaceReservations.updatedAt })
                .from(workspaceReservations)
                .where(
                  and(
                    eq(workspaceReservations.id, workspaceReservationId),
                    eq(workspaceReservations.paymentState, input.state),
                    eq(workspaceReservations.activePaymentAttemptId, input.id)
                  )
                )
                .limit(1);

              if (!consistent) {
                return yield* lifecycleStateError(
                  "markTerminal",
                  { type: "paymentAttemptId", id: input.id },
                  "Only the active pending attempt on a held reservation can mark payment terminal."
                );
              }

              yield* PromotionClaims.release({
                paymentAttemptId: input.id,
                releasedAt: terminalAt,
                releaseReason: input.failureCode,
              });
              yield* ReferralInvitationLedger.release({
                paymentAttemptId: input.id,
                releasedAt: terminalAt,
                releaseReason: input.failureCode,
              });
              return {
                attempt: toPaymentAttempt(attempt),
                changed: false,
                timestamp: consistent.updatedAt,
              };
            })
          );
        }
      );

      return { markTerminal } satisfies IPaymentTerminalTransitions;
    })
  );
}
