import { and, eq, gt, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import { paymentAttempts, webhookEvents } from "../../../../db/schema";
import { holdsUnsettledProviderMoney } from "./unsettled-provider-money";

const unansweredNotification = (
  db: WorkspaceDatabaseClient,
  pick: "min" | "max",
  since?: typeof paymentAttempts.endedCheckedAt,
  cutoff?: Temporal.Instant
) =>
  sql`(${db
    .select({
      due: sql`${sql.raw(pick)}(${webhookEvents.receivedAt}) + interval '2 minutes'`,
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

/** Give the notification two minutes to settle. A new failed notification
 * remains independent of the one unsolicited follow-up for an ended card. */
export const notificationDue = (
  db: WorkspaceDatabaseClient,
  since?: typeof paymentAttempts.endedCheckedAt
) => unansweredNotification(db, "min", since);

/** Only a failed notification can request a wake for an ended card, also when
 * its money is held: it may report the capture. Without one, held money stays
 * on the hourly sweep path regardless of age.
 * The unsolicited check is for recent cards without a successful follow-up.
 * It needs a payment page's security token. A renewal's charge has none, and
 * the pass sweep asks about it every hour instead. */
export const endedCardChecks = (
  db: WorkspaceDatabaseClient,
  now: Temporal.Instant
) => {
  const cutoff = now.subtract({ hours: 7 * 24 });
  const { endedCheckedAt } = paymentAttempts;
  const notification = unansweredNotification(
    db,
    "min",
    endedCheckedAt,
    cutoff
  );
  // The earliest notification decides when to check. The latest one decides
  // when to give up, so an old one cannot age out newer evidence.
  const latest = unansweredNotification(db, "max", endedCheckedAt, cutoff);
  const evidence = sql`coalesce(${latest}, ${paymentAttempts.createdAt})`;
  // A claim reserves five minutes until an answer stamps that same instant.
  const claim = paymentAttempts.refundCheckedAt;
  const lease = sql`case when ${claim} is distinct from ${paymentAttempts.endedCheckedAt}
    then ${claim} + interval '5 minutes' end`;
  const notificationCheck = sql`case when ${notification} is not null then greatest(${notification}, ${lease}) end`;
  const followUp = sql`${paymentAttempts.updatedAt} + interval '24 hours'`;
  const sweep = sql`least(${notificationCheck}, case when ${holdsUnsettledProviderMoney}
    then coalesce(${paymentAttempts.refundCheckedAt} + interval '1 hour', ${paymentAttempts.updatedAt})
    when ${isNotNull(paymentAttempts.securityToken)} and ${paymentAttempts.createdAt} > ${cutoff}::timestamptz and
      (${paymentAttempts.endedCheckedAt} is null or ${paymentAttempts.endedCheckedAt} < ${followUp}) then greatest(${followUp}, ${lease})
    end)`;
  return { notification, notificationCheck, evidence, sweep };
};
