import type { CustomerReservationSettlement } from "@deskohub/workspace-customer-api";
import { and, eq, type SQL, sql } from "drizzle-orm";
import {
  passEntryClaims,
  paymentAttempts,
  workspaceReservations,
} from "../../../db/schema";

/** The reservation's Entry pack claim, in any status or only `status`. */
const entryPackClaim = (status?: typeof passEntryClaims.$inferSelect.status) =>
  sql`exists (select 1 from ${passEntryClaims} where ${and(
    eq(passEntryClaims.reservationId, workspaceReservations.id),
    status && eq(passEntryClaims.status, status)
  )})`;

/**
 * Whether the payment attempt keeps part of its amount: more than it
 * refunded, and, while it owes a refund, more than it owes (an unknown
 * target owes the whole amount).
 */
const keepsPaidAmount = sql`${paymentAttempts.amountValue} > greatest(
  coalesce(${paymentAttempts.refundedAmountValue}, 0),
  case when ${paymentAttempts.refundState} = 'required'
    then coalesce(${paymentAttempts.refundTargetValue}, ${paymentAttempts.amountValue})
    else 0 end)`;

const activePaymentSettlement = sql`(select case
    when ${eq(paymentAttempts.amountValue, 0)} then 'free'
    when ${keepsPaidAmount} then 'paid'
  end from ${paymentAttempts} where ${and(
    eq(paymentAttempts.id, workspaceReservations.activePaymentAttemptId),
    eq(paymentAttempts.state, "paid")
  )})`;

const settlement = sql`case
  when ${entryPackClaim("consumed")} then 'entry-pack'
  when ${workspaceReservations.passId} is not null or ${entryPackClaim()} then null
  when ${eq(workspaceReservations.paymentState, "paid")} then ${activePaymentSettlement}
end`;

/**
 * How a `workspace_reservations` row was settled; null while it isn't, or
 * can't be told. The one rule for the account's history and campaigns'
 * payment conditions.
 *
 * A consumed Entry pack claim paid the visit even when money paid for
 * add-ons. Any other claim, such as a released one, and an Unlimited pass
 * day leave no settlement: their attempt's amount tells nothing of the
 * visit's price. Otherwise the paid order's active payment tells: a zero
 * amount, such as a fully discounted order, is free, and money kept after a
 * refund made or owed (in full when no target is set) is paid.
 */
export const reservationSettlement: SQL<CustomerReservationSettlement | null> =
  // Nested, so a single-table select keeps the columns' table names.
  sql<CustomerReservationSettlement | null>`(${settlement})`;
