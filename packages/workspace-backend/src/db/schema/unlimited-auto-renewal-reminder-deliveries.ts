import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { unlimitedAutoRenewalAuthorizations } from "./unlimited-auto-renewal-authorizations";

export const unlimitedAutoRenewalReminderDeliveryStates = [
  "pending",
  "sending",
  "sent",
] as const;
export type UnlimitedAutoRenewalReminderDeliveryState =
  (typeof unlimitedAutoRenewalReminderDeliveryStates)[number];

/** Durable, PII-free delivery state for each scheduled renewal reminder. */
export const unlimitedAutoRenewalReminderDeliveries = pgTable(
  "unlimited_auto_renewal_reminder_deliveries",
  {
    paymentAttemptId: text("payment_attempt_id")
      .notNull()
      .$type<PaymentAttemptId>()
      .references(() => unlimitedAutoRenewalAuthorizations.paymentAttemptId, {
        onDelete: "cascade",
      }),
    renewalOn: date("renewal_on", { mode: "string" })
      .notNull()
      .$type<PlainDate>(),
    state: text("state")
      .$type<UnlimitedAutoRenewalReminderDeliveryState>()
      .notNull()
      .default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    claimToken: text("claim_token"),
    claimExpiresAt: instant("claim_expires_at"),
    sentAt: instant("sent_at"),
    lastFailureCode: text("last_failure_code"),
    createdAt: instant("created_at").notNull().default(sql`now()`),
    updatedAt: instant("updated_at").notNull().default(sql`now()`),
  },
  (t) => [
    primaryKey({
      columns: [t.paymentAttemptId, t.renewalOn],
      name: "unlimited_auto_renewal_reminder_deliveries_pk",
    }),
    index("unlimited_auto_renewal_reminder_due_idx").on(
      t.renewalOn,
      t.state,
      t.paymentAttemptId
    ),
    check(
      "unlimited_auto_renewal_reminder_state_check",
      sql`${t.state} in ('pending', 'sending', 'sent') and (
        (${t.state} = 'pending' and ${t.claimToken} is null and ${t.claimExpiresAt} is null and ${t.sentAt} is null) or
        (${t.state} = 'sending' and ${t.claimToken} is not null and ${t.claimExpiresAt} is not null and ${t.sentAt} is null) or
        (${t.state} = 'sent' and ${t.claimToken} is null and ${t.claimExpiresAt} is null and ${t.sentAt} is not null)
      )`
    ),
    check(
      "unlimited_auto_renewal_reminder_attempt_count_check",
      sql`${t.attemptCount} >= 0`
    ),
  ]
);
