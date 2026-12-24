import { and, eq, exists, gt, lte, ne } from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "../../../../db/database.service";
import { paymentAttempts, webhookEvents } from "../../../../db/schema";

/** Leaves a notification to its own delivery, which may still be running. */
const notificationSettlesWithin = { minutes: 2 } as const;

/**
 * A row condition on `payment_attempts`: its provider reported on the payment,
 * but the notification never settled, for example because the provider didn't
 * answer our lookup. The provider may not send it again.
 */
export const hasUnsettledNotification = (
  db: WorkspaceDatabaseClient,
  { now, sinceLastCheck = false }: UnsettledNotificationInput
) =>
  exists(
    db
      .select({ id: webhookEvents.id })
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.provider, paymentAttempts.provider),
          eq(webhookEvents.providerOrderId, paymentAttempts.providerOrderId),
          ne(webhookEvents.state, "processed"),
          lte(
            webhookEvents.receivedAt,
            now.subtract(notificationSettlesWithin)
          ),
          ...(sinceLastCheck
            ? [gt(webhookEvents.receivedAt, paymentAttempts.refundCheckedAt)]
            : [])
        )
      )
  );

interface UnsettledNotificationInput {
  readonly now: Temporal.Instant;
  /** Only a notification newer than the last provider check counts. */
  readonly sinceLastCheck?: boolean;
}
