import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import { paymentAttempts } from "../../../../db/schema";

/**
 * Why money the provider reports on a payment that ended unpaid needs staff:
 * it is held but not captured, it doesn't match the payment Workspace asked for,
 * or part of it was refunded. Workspace can settle none of them.
 */
export type UnsettledPaymentProblem =
  | "not_captured"
  | "mismatch"
  | "partly_refunded";

/**
 * Kept as the attempt's last provider status. The attempt keeps its failure
 * code, which decides what its order still allows.
 */
export const unsettledProviderMoneyStatuses = {
  not_captured: "workspace_money_not_captured",
  mismatch: "workspace_payment_mismatch",
  partly_refunded: "workspace_payment_partly_refunded",
} as const satisfies Record<UnsettledPaymentProblem, string>;

const statuses = Object.values(unsettledProviderMoneyStatuses);

/** A payment attempt whose money staff have to settle at the provider. */
export const holdsUnsettledProviderMoney = and(
  inArray(paymentAttempts.lastProviderStatus, statuses),
  ne(paymentAttempts.state, "paid")
);

/** The attempt's problem as a column, null when it has none. */
export const unsettledPaymentProblem = sql<UnsettledPaymentProblem | null>`case
  when ${paymentAttempts.state} = 'paid' then null
  when ${paymentAttempts.lastProviderStatus} = ${unsettledProviderMoneyStatuses.not_captured} then 'not_captured'
  when ${paymentAttempts.lastProviderStatus} = ${unsettledProviderMoneyStatuses.mismatch} then 'mismatch'
  when ${paymentAttempts.lastProviderStatus} = ${unsettledProviderMoneyStatuses.partly_refunded} then 'partly_refunded'
end`;

/**
 * Stores what the check at `checkedAt` found: money staff have to settle at
 * the provider, or none any more. A payment settled or claimed again since
 * stays as it is.
 */
export const recordUnsettledProviderMoney = (
  db: WorkspaceDatabaseClient,
  input: {
    readonly paymentAttemptId: PaymentAttemptId;
    readonly checkedAt: Temporal.Instant;
    readonly problem: UnsettledPaymentProblem | undefined;
    readonly providerStatus: string | undefined;
  }
) =>
  db
    .update(paymentAttempts)
    .set({
      endedCheckedAt: sql`case when ${paymentAttempts.state} in ('failed','cancelled','expired')
        then ${input.checkedAt}::timestamptz else ${paymentAttempts.endedCheckedAt} end`,
      lastProviderStatus: input.problem
        ? unsettledProviderMoneyStatuses[input.problem]
        : sql`case when ${holdsUnsettledProviderMoney} then ${input.providerStatus ?? null} else ${paymentAttempts.lastProviderStatus} end`,
    })
    .where(
      and(
        eq(paymentAttempts.id, input.paymentAttemptId),
        eq(paymentAttempts.refundCheckedAt, input.checkedAt),
        ne(paymentAttempts.state, "paid")
      )
    );
