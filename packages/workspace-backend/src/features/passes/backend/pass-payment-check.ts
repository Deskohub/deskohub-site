import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { currentPreciseInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
} from "drizzle-orm";
import { Duration, Effect } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import { orders, paymentAttempts } from "../../../db/schema";
import type { OrderPaymentHandler } from "../../checkout/backend/payment/order-payment-handler";
import { PaymentProviders } from "../../checkout/backend/payment/payment-provider";
import { findUnsettledProblem } from "../../checkout/backend/payment/unsettled-payment-problem";
import { isVerifiableProviderPaymentAttempt } from "../../checkout/backend/payment/verifiable-provider-payment-attempt";
import { toPaymentAttempt } from "../../checkout/backend/repositories/payment-attempt.repository";
import { hasUnsettledNotification } from "../../checkout/backend/repositories/unsettled-payment-notification";
import {
  holdsUnsettledProviderMoney,
  recordUnsettledProviderMoney,
} from "../../checkout/backend/repositories/unsettled-provider-money";

/** How long after its creation an ended payment may still turn out paid. */
const endedPaymentLookback = { hours: 7 * 24 } as const;
/** How often Nexi is asked whether staff settled a payment's money. */
const unsettledMoneyRecheckAfter = { hours: 1 } as const;
const verificationDeadline = Duration.seconds(8);

/**
 * A row condition on `payment_attempts`: the payment ended unpaid here, and
 * its provider reported on it without an answer to our lookup, or holds money
 * of it that staff have to settle. A payment page takes another card after a
 * refused one, so its payment can succeed after it ended here.
 */
export const isEndedPaymentCheckDue = (
  db: WorkspaceDatabaseClient,
  now: Temporal.Instant
) =>
  and(
    inArray(paymentAttempts.state, ["failed", "cancelled", "expired"]),
    isNotNull(paymentAttempts.providerOrderId),
    isNotNull(paymentAttempts.securityToken),
    or(
      and(
        gt(paymentAttempts.createdAt, now.subtract(endedPaymentLookback)),
        hasUnsettledNotification(db, { now }),
        or(
          isNull(paymentAttempts.refundCheckedAt),
          hasUnsettledNotification(db, { now, sinceLastCheck: true })
        )
      ),
      and(
        holdsUnsettledProviderMoney,
        lte(
          paymentAttempts.refundCheckedAt,
          now.subtract(unsettledMoneyRecheckAfter)
        )
      )
    )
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
