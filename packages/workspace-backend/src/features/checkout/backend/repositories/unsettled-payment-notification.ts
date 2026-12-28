import { and, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import { paymentAttempts, webhookEvents } from "../../../../db/schema";
import { holdsUnsettledProviderMoney } from "./unsettled-provider-money";

/** Give the notification two minutes to settle. A new failed notification
 * remains independent of the one unsolicited follow-up for an ended card. */
export const notificationDue = (
  db: WorkspaceDatabaseClient,
  since?: typeof paymentAttempts.endedCheckedAt,
  cutoff?: Temporal.Instant
) =>
  sql`(${db
    .select({
      due: sql`min(${webhookEvents.receivedAt}) + interval '2 minutes'`,
    })
    .from(webhookEvents)
    .where(
      and(
        eq(webhookEvents.provider, paymentAttempts.provider),
        eq(webhookEvents.providerOrderId, paymentAttempts.providerOrderId),
        ne(webhookEvents.state, "processed"),
        since && or(isNull(since), gt(webhookEvents.receivedAt, since)),
        cutoff &&
          or(
            gt(paymentAttempts.createdAt, cutoff),
            gt(webhookEvents.receivedAt, cutoff)
          )
      )
    )})`;

/** Only a failed notification can request a wake for an ended card.
 * Known provider money stays on the hourly sweep path regardless of age.
 * The unsolicited check is for recent cards without a successful follow-up. */
export const endedCardChecks = (
  db: WorkspaceDatabaseClient,
  now: Temporal.Instant
) => {
  const cutoff = now.subtract({ hours: 7 * 24 });
  const failed = notificationDue(db, paymentAttempts.endedCheckedAt, cutoff);
  const notification = sql`case when ${holdsUnsettledProviderMoney} then null else ${failed} end`;
  const followUp = sql`${paymentAttempts.updatedAt} + interval '24 hours'`;
  const sweep = sql`case when ${holdsUnsettledProviderMoney}
    then coalesce(${paymentAttempts.refundCheckedAt} + interval '1 hour', ${paymentAttempts.updatedAt})
    else least(${failed}, case when ${paymentAttempts.createdAt} > ${cutoff}::timestamptz and
      (${paymentAttempts.endedCheckedAt} is null or ${paymentAttempts.endedCheckedAt} < ${followUp}) then ${followUp} end)
    end`;
  return { notification, sweep };
};
