import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { currentPreciseInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { Duration, Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { orders, paymentAttempts } from "../../../db/schema";
import type { OrderPaymentHandler } from "../../checkout/backend/payment/order-payment-handler";
import { PaymentProviders } from "../../checkout/backend/payment/payment-provider";
import { findUnsettledProblem } from "../../checkout/backend/payment/unsettled-payment-problem";
import { isVerifiableProviderPaymentAttempt } from "../../checkout/backend/payment/verifiable-provider-payment-attempt";
import { toPaymentAttempt } from "../../checkout/backend/repositories/payment-attempt.repository";
import { recordUnsettledProviderMoney } from "../../checkout/backend/repositories/unsettled-provider-money";

const verificationDeadline = Duration.seconds(8);

export const endedPassCard = and(
  inArray(paymentAttempts.state, ["failed", "cancelled", "expired"]),
  isNotNull(paymentAttempts.providerOrderId),
  isNotNull(paymentAttempts.securityToken)
);

/**
 * Asks the provider about a pass payment. One that ended unpaid here but holds
 * its whole amount starts recovery, which grants the pass or requires a refund.
 * Money only staff can settle is recorded for them. A failed lookup records
 * nothing, so the next run asks again. Answers what the provider reported.
 */
export const checkPassPayment = Effect.fn("passPurchase.checkPayment")(
  function* (
    handler: OrderPaymentHandler,
    input: {
      readonly orderId: OrderId;
      readonly paymentAttemptId: typeof paymentAttempts.$inferSelect.id;
      readonly checkedAt: Temporal.Instant;
    }
  ) {
    const { orderId, paymentAttemptId, checkedAt } = input;
    const { db } = yield* WorkspaceDatabase;
    const providers = yield* PaymentProviders;
    const [row] = yield* db
      .select({ attempt: paymentAttempts, correlationId: orders.correlationId })
      .from(paymentAttempts)
      .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
      .where(eq(paymentAttempts.id, paymentAttemptId));
    const attempt = row && toPaymentAttempt(row.attempt);
    if (!row || !isVerifiableProviderPaymentAttempt(attempt)) return undefined;
    const verification = yield* providers.forAttempt(attempt.provider).verify({
      providerOrderId: attempt.providerOrderId,
      correlationId: row.correlationId,
      amount: attempt.amount,
      securityToken: attempt.securityToken,
      deadline: verificationDeadline,
    });

    const { mismatches, providerOperationId, providerStatus } = verification;
    if (mismatches.length === 0 && verification.status === "success") {
      // An open payment is finalized, not recovered.
      if (attempt.state === "created" || attempt.state === "pending")
        return verification;
      yield* Effect.logWarning(
        "Provider reports a pass payment that ended unpaid as paid",
        { orderId, paymentAttemptId }
      );
      yield* handler.startRecovery({
        orderId,
        paymentAttemptId,
        providerOperationId,
        providerStatus,
        verifiedPaidAt: yield* currentPreciseInstant,
      });
      return verification;
    }

    const problem = findUnsettledProblem(verification);
    if (problem) {
      yield* Effect.logError(
        "A pass payment holds money staff have to settle at its provider",
        { orderId, paymentAttemptId, problem, mismatches, providerStatus }
      );
    }
    // Ended cards already own a claim. Never overwrite a newer claimant.
    if (attempt.state === "created" || attempt.state === "pending")
      yield* db
        .update(paymentAttempts)
        .set({ refundCheckedAt: checkedAt })
        .where(
          and(
            eq(paymentAttempts.id, paymentAttemptId),
            ne(paymentAttempts.state, "paid")
          )
        );
    yield* recordUnsettledProviderMoney(db, {
      paymentAttemptId,
      checkedAt,
      problem,
      providerStatus,
    });
    return verification;
  }
);
