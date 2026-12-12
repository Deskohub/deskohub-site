import { getUnlimitedRenewalPath } from "@deskohub/workspace-domain/features/passes/routes";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import {
  unlimitedAutoRenewalAuthorizations as authorizations,
  customerAccounts,
  orders,
  passPurchases,
  paymentAttempts,
} from "../../../db/schema";
import { authUser } from "../../../db/schema/auth";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";
import {
  eligibleUnlimitedRenewalSource,
  unlimitedRenewalIntentOpen,
} from "./unlimited-auto-renewals";
import { sendUnlimitedRenewalFailureEmail } from "./unlimited-renewal-failure-email";

const successorOrder = alias(orders, "renewal_successor_order");
const successorPurchase = alias(passPurchases, "renewal_successor_purchase");
const successorAttempt = alias(paymentAttempts, "renewal_successor_attempt");

const failureNotices = (db: WorkspaceDatabaseClient) =>
  db
    .select({
      sourcePaymentAttemptId: authorizations.paymentAttemptId,
      orderId: successorOrder.id,
      paymentAttemptId: successorAttempt.id,
      renewalOrderId: passPurchases.id,
      renewalOn: authorizations.nextRenewalOn,
      amountValue: successorAttempt.amountValue,
      amountExponent: successorAttempt.amountExponent,
      currency: successorAttempt.currency,
      email: authUser.email,
      name: authUser.name,
      locale: authUser.locale,
      purchaseLocale: successorPurchase.locale,
    })
    .from(authorizations)
    .innerJoin(
      paymentAttempts,
      eq(paymentAttempts.id, authorizations.paymentAttemptId)
    )
    .innerJoin(
      orders,
      and(
        eq(orders.id, paymentAttempts.orderId),
        eq(orders.activePaymentAttemptId, paymentAttempts.id)
      )
    )
    .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
    .innerJoin(
      customerAccounts,
      eq(customerAccounts.id, passPurchases.holderAccountId)
    )
    .innerJoin(
      successorOrder,
      eq(successorOrder.id, authorizations.scheduledOrderId)
    )
    .innerJoin(successorPurchase, eq(successorPurchase.id, successorOrder.id))
    .innerJoin(
      successorAttempt,
      and(
        eq(successorAttempt.orderId, successorOrder.id),
        eq(successorAttempt.id, successorOrder.activePaymentAttemptId)
      )
    )
    .innerJoin(authUser, eq(authUser.id, customerAccounts.id))
    .where(
      and(
        isNotNull(authorizations.scheduledOrderId),
        isNull(authorizations.failureNoticeSentAt),
        isNotNull(authorizations.providerContractId),
        unlimitedRenewalIntentOpen,
        eligibleUnlimitedRenewalSource,
        eq(successorOrder.kind, "pass-purchase"),
        inArray(successorOrder.paymentState, ["failed", "cancelled"]),
        eq(successorPurchase.product, "unlimited"),
        eq(successorPurchase.autoRenew, true),
        eq(successorPurchase.renewsPassId, passPurchases.id),
        eq(successorPurchase.buyerAccountId, customerAccounts.id),
        eq(successorPurchase.holderAccountId, customerAccounts.id),
        eq(successorAttempt.provider, "nexi"),
        inArray(successorAttempt.state, ["failed", "cancelled"]),
        eq(successorAttempt.state, successorOrder.paymentState),
        eq(authUser.emailVerified, true),
        isNull(authUser.deletionRequestedAt)
      )
    )
    .orderBy(asc(authorizations.nextRenewalOn), asc(authorizations.acceptedAt));

/** Sends one durable transactional notice for each definitive failed renewal. */
export const runUnlimitedRenewalFailureNotices = Effect.fn(
  "runUnlimitedRenewalFailureNotices"
)(function* (input: {
  readonly now: Temporal.Instant;
  readonly limit: number;
}) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const origin = yield* workspaceCallbackOriginConfig;
  const result = yield* transaction(
    Effect.gen(function* () {
      const rows = yield* failureNotices(db)
        .limit(input.limit)
        .for("update", { of: authorizations, skipLocked: true });
      let sent = 0;
      let failed = 0;

      for (const row of rows) {
        const locale = row.locale ?? row.purchaseLocale;
        const checkoutPath = getUnlimitedRenewalPath(
          locale,
          row.renewalOrderId
        );
        const checkoutUrl = new URL(checkoutPath, origin).toString();
        const sendResult = yield* sendUnlimitedRenewalFailureEmail({
          orderId: row.orderId,
          paymentAttemptId: row.paymentAttemptId,
          renewalOn: row.renewalOn,
          amount: {
            value: row.amountValue,
            exponent: row.amountExponent,
            currency: row.currency,
          } satisfies Money,
          recipient: {
            email: row.email,
            ...(row.name.trim() !== "" && { name: row.name }),
          },
          locale,
          checkoutUrl,
        }).pipe(Effect.result);

        if (sendResult._tag === "Success") {
          yield* db
            .update(authorizations)
            .set({
              failureNoticeSentAt: input.now,
              cancelledAt: input.now,
            })
            .where(
              and(
                eq(authorizations.paymentAttemptId, row.sourcePaymentAttemptId),
                isNull(authorizations.failureNoticeSentAt)
              )
            );
          sent++;
        } else {
          yield* Effect.logWarning(
            "Unlimited renewal failure notice could not be sent"
          );
          failed++;
        }
      }

      return { outcome: "processed" as const, sent, failed };
    })
  );
  return result;
});
