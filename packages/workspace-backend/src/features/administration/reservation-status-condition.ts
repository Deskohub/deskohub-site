import type { AdministrationReservationListStatusFilter } from "@deskohub/workspace-admin-api";
import { reservationStatusLabels } from "@deskohub/workspace-domain/features/administration/reservation-status-labels";
import type { ReservationStatusRead } from "@deskohub/workspace-domain/features/administration/reservation-status-read";
import { temporalInstantToDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  isNotNull,
  isNull,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  fioPaymentSettlements,
  paymentAttempts,
  workspaceReservations,
} from "../../db/schema";
import { pendingFioRefundCondition } from "../checkout/backend/repositories/fio-payment-settlement.repository";
import {
  defaultProgress,
  defaultStatusCode,
  progressRules,
  type ReservationProgress,
  statusRules,
} from "./reservation-status";
import {
  cancelled,
  holdExpired,
  type ReservationFact,
  refundOwed,
  reservationIs,
  withdrawalSettlementFailingCondition,
} from "./reservation-status-facts";

const confirmed = (asOf?: Temporal.Instant) =>
  asOf
    ? sql`${workspaceReservations.reservationConfirmedAt} <= ${temporalInstantToDate(asOf)}`
    : isNotNull(workspaceReservations.reservationConfirmedAt);

/** Cancellation in progress or failed: undated, so read as it is now. */
const cancellationUnsettled = reservationIs(
  "cancelling",
  "cancellation_failed"
).condition();

/**
 * A reservation booked as it stood at `asOf`: confirmed by then and not
 * cancelled by then. Without an instant, as it stands now.
 */
export const bookedReservationConditionAt = (asOf?: Temporal.Instant): SQL =>
  and(
    confirmed(asOf),
    not(cancelled.condition(asOf)),
    not(cancellationUnsettled)
  ) ?? sql`false`;

/**
 * A reservation the customer booked: confirmed and never cancelled, whether or
 * not fulfillment succeeded. Abandoned and expired checkouts never confirm.
 */
export const bookedReservationCondition = bookedReservationConditionAt();

/** What the first rule that applies gives, in order, as the row's status reads. */
const firstRule = <Rule extends { readonly when: ReservationFact }>(
  rules: readonly Rule[],
  {
    asOf,
    otherwise,
    give,
  }: {
    readonly asOf?: Temporal.Instant;
    readonly otherwise: string;
    readonly give: (rule: Rule) => string;
  }
) =>
  sql<string>`(case ${sql.join(
    rules.map(
      (rule) => sql`when ${rule.when.condition(asOf)} then ${give(rule)}::text`
    ),
    sql` `
  )} else ${otherwise}::text end)`;

const progressIs = (progress: ReservationProgress, asOf?: Temporal.Instant) =>
  sql`${firstRule(progressRules, {
    asOf,
    otherwise: defaultProgress,
    give: (rule) => rule.progress,
  })} = ${progress}`;

const statusNeedsAttention = sql`${firstRule(statusRules, {
  otherwise: "no",
  give: (rule) => (rule.attention ? "yes" : "no"),
})} = 'yes'`;

/** The label of the status shown, to order the list by. */
export const reservationStatusLabel = firstRule(statusRules, {
  otherwise: reservationStatusLabels[defaultStatusCode],
  give: ({ code }) => reservationStatusLabels[code],
});

/** A reservation the customer received: finished and never cancelled. */
export const successfulReservationCondition = progressIs("complete");

/**
 * SQL condition selecting Workspace reservations by an operator-facing status,
 * so every reservation filter shares the admin status vocabulary. A
 * reservation is in exactly one of in progress, complete and cancelled. The
 * two work queues, which hold what staff have to act on, go across them.
 *
 * Given `asOf`, the progress the reservation had then, as far as the stored
 * transition timestamps date it; {@link undatedStatusChangeAt} reports the
 * reservations where they can't.
 */
export const reservationStatusCondition = (
  status: AdministrationReservationListStatusFilter,
  asOf?: Temporal.Instant
): SQL => {
  if (status === "needs_refund") return refundOwed.condition();
  if (status === "needs_attention") {
    return (
      or(
        statusNeedsAttention,
        refundOwed.condition(),
        withdrawalSettlementFailingCondition
      ) ?? sql`false`
    );
  }
  return progressIs(status, asOf);
};

export type { ReservationStatusRead } from "@deskohub/workspace-domain/features/administration/reservation-status-read";

/** A finished booking whose new access details failed is still finished. */
const firstDeliveryFailed = and(
  eq(workspaceReservations.fulfillmentState, "failed"),
  isNull(workspaceReservations.fulfilledAt)
);

/**
 * When the reservation last changed in a way the stored timestamps can't
 * date for these statuses, or null. Before that instant, a condition as of
 * an earlier moment reads the reservation's current state, or guesses the
 * state before a dated one, so the result is approximate:
 *
 * - a cancellation in progress or failed, and a cancelled or expired legacy
 *   row without its timestamp, are dated only by the row's last update;
 * - for the groups that read fulfillment, a failure erases the fulfillment
 *   it may have followed, and a retry of a failed fulfillment, or a recovery
 *   from one, which keeps the failure's time, is dated only by the row's
 *   last update. A failure to send a finished booking its new access details
 *   doesn't undo that, so it needs no date;
 * - a refund requirement carries no timestamp of its own.
 *
 * Not reported: a failure recovered before recoveries kept its time reads
 * as still in progress then.
 */
export const undatedStatusChangeAt = (
  statuses: ReadonlySet<ReservationStatusRead>
): SQL => {
  const readsCancellation = [...statuses].some(
    (status) => status !== "needs_refund"
  );
  const readsFulfillment =
    statuses.has("complete") || statuses.has("in_progress");
  const changes = [
    readsCancellation &&
      sql`case when ${or(
        cancellationUnsettled,
        and(
          cancelled.condition(),
          isNull(workspaceReservations.reservationCancelledAt)
        ),
        and(
          holdExpired.condition(),
          isNull(workspaceReservations.reservationHoldExpiredAt),
          isNull(workspaceReservations.reservationHoldExpiresAt)
        )
      )} then ${workspaceReservations.updatedAt} end`,
    readsFulfillment &&
      sql`case
        when ${firstDeliveryFailed} then ${workspaceReservations.fulfillmentFailedAt}
        when ${workspaceReservations.fulfilledAt} < ${workspaceReservations.fulfillmentFailedAt} then null
        when ${workspaceReservations.fulfillmentFailedAt} is not null then ${workspaceReservations.updatedAt}
      end`,
    statuses.has("needs_refund") &&
      sql`(
        select max(${paymentAttempts.updatedAt}) from ${paymentAttempts}
        where ${paymentAttempts.workspaceReservationId} = ${workspaceReservations.id}
          and ${paymentAttempts.refundState} <> 'not_required'
      )`,
    statuses.has("needs_refund") &&
      sql`(
        select max(greatest(${fioPaymentSettlements.observedAt}, ${fioPaymentSettlements.refundedAt}))
        from ${fioPaymentSettlements}
        inner join ${paymentAttempts}
          on ${paymentAttempts.id} = ${fioPaymentSettlements.paymentAttemptId}
        where ${paymentAttempts.workspaceReservationId} = ${workspaceReservations.id}
          and (${pendingFioRefundCondition} or ${fioPaymentSettlements.disposition} = 'refunded')
      )`,
  ].filter((change): change is SQL => change !== false);
  return changes.length === 0
    ? sql`null`
    : sql`greatest(${sql.join(changes, sql`, `)})`;
};
