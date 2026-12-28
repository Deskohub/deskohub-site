import { and, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import { paymentAttempts, webhookEvents } from "../../../../db/schema";

/** Give the notification two minutes to settle. A new failed notification
 * remains independent of the one unsolicited follow-up for an ended card. */
export const notificationDue = (
  db: WorkspaceDatabaseClient,
  since?: typeof paymentAttempts.endedCheckedAt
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
        since && or(isNull(since), gt(webhookEvents.receivedAt, since))
      )
    )})`;

/** Only the sweep selects the one-day follow-up. Never include it in a
 * successor. An interrupted or failed lookup has no successful check stamp. */
export const endedCheckDue = (
  db: WorkspaceDatabaseClient,
  includeFollowUp: boolean
) => {
  const notification = notificationDue(db, paymentAttempts.endedCheckedAt);
  if (!includeFollowUp) return notification;
  const followUp = sql`${paymentAttempts.updatedAt} + interval '24 hours'`;
  return sql`least(${notification}, case when ${paymentAttempts.endedCheckedAt} is null
    or ${paymentAttempts.endedCheckedAt} < ${followUp} then ${followUp} end)`;
};
