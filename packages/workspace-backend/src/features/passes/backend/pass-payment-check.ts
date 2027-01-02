import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { currentPreciseInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { Duration, Effect } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import {
  unlimitedRenewalAgreements as agreements,
  orders,
  paymentAttempts,
} from "../../../db/schema";
import type { OrderPaymentHandler } from "../../checkout/backend/payment/order-payment-handler";
import { PaymentProviders } from "../../checkout/backend/payment/payment-provider";
import { findUnsettledProblem } from "../../checkout/backend/payment/unsettled-payment-problem";
import {
  isProviderPaymentAttempt,
  toPaymentAttempt,
} from "../../checkout/backend/repositories/payment-attempt.repository";
import { recordUnsettledProviderMoney } from "../../checkout/backend/repositories/unsettled-provider-money";

const verificationDeadline = Duration.seconds(8);

/**
 * A row condition on `payment_attempts`: a renewal's charge that ended here
 * without an answer from Nexi. It has no payment page, so Nexi sends nothing
 * about it and it can only be asked for.
 */
const isWrittenOffRenewalCharge = (db: WorkspaceDatabaseClient) =>
  and(
    eq(paymentAttempts.state, "expired"),
    exists(
      db
        .select({ id: agreements.id })
        .from(agreements)
        .where(eq(agreements.renewalOrderId, paymentAttempts.orderId))
    )
  );

/**
 * A written-off renewal charge is asked about every hour for a week. Like held
 * money, it never requests a wake of its own.
 */
export const isWrittenOffRenewalCheckDue = (
  db: WorkspaceDatabaseClient,
  now: Temporal.Instant
) =>
  and(
    isWrittenOffRenewalCharge(db),
    gt(paymentAttempts.createdAt, now.subtract({ hours: 7 * 24 })),
    or(
      isNull(paymentAttempts.refundCheckedAt),
      lte(paymentAttempts.refundCheckedAt, now.subtract({ hours: 1 }))
    )
  );

/** A pass payment that ended unpaid here and that its provider can look up. */
export const isEndedPassPayment = (db: WorkspaceDatabaseClient) =>
  and(
    inArray(paymentAttempts.state, ["failed", "cancelled", "expired"]),
    isNotNull(paymentAttempts.providerOrderId),
    or(isNotNull(paymentAttempts.securityToken), isWrittenOffRenewalCharge(db))
  );

/**
 * Asks the provider about a pass payment. One that ended unpaid here but holds
 * its whole amount starts recovery, which grants the pass or requires a refund.
 * Money only staff can settle is recorded for them. A failed lookup records
 * nothing, so the next run asks again, but about a renewal's charge only an
 * hour later. Answers what the provider reported.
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
      .select({
        attempt: paymentAttempts,
        correlationId: orders.correlationId,
        isWrittenOffRenewal: sql<boolean>`${isWrittenOffRenewalCharge(db)}`,
      })
      .from(paymentAttempts)
      .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
      .where(eq(paymentAttempts.id, paymentAttemptId));
    const attempt = row && toPaymentAttempt(row.attempt);
    if (
      !attempt ||
      !isProviderPaymentAttempt(attempt) ||
      !(attempt.securityToken || row.isWrittenOffRenewal)
    )
      return undefined;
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
