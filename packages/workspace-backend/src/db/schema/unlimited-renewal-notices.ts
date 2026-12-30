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
import { quotedSqlList } from "./sql-list";
import { unlimitedRenewalAgreements } from "./unlimited-renewal-agreements";

/**
 * `reminder` precedes a charge. The others say what came of a renewal that
 * gave no pass: nothing was paid, Nexi never said whether it was, or the
 * payment goes back.
 */
export const unlimitedRenewalNoticeKinds = [
  "reminder",
  "customer-not-renewed",
  "staff-not-renewed",
  "customer-unconfirmed",
  "staff-unconfirmed",
  "customer-refund",
  "staff-refund",
] as const;
export type UnlimitedRenewalNoticeKind =
  (typeof unlimitedRenewalNoticeKinds)[number];

export const unlimitedRenewalNoticeStates = [
  "pending",
  "sending",
  "sent",
] as const;

/** Durable, PII-free delivery state of each email about one planned renewal. */
export const unlimitedRenewalNotices = pgTable(
  "unlimited_renewal_notices",
  {
    agreementId: text("agreement_id")
      .notNull()
      .references(() => unlimitedRenewalAgreements.id, {
        onDelete: "cascade",
      }),
    kind: text("kind").notNull().$type<UnlimitedRenewalNoticeKind>(),
    renewalOn: date("renewal_on", { mode: "string" })
      .notNull()
      .$type<PlainDate>(),
    state: text("state")
      .$type<(typeof unlimitedRenewalNoticeStates)[number]>()
      .notNull()
      .default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    claimToken: text("claim_token"),
    claimExpiresAt: instant("claim_expires_at"),
    sentAt: instant("sent_at"),
    createdAt: instant("created_at").notNull().default(sql`now()`),
    updatedAt: instant("updated_at").notNull().default(sql`now()`),
  },
  (t) => [
    primaryKey({
      columns: [t.agreementId, t.kind, t.renewalOn],
      name: "unlimited_renewal_notices_pk",
    }),
    index("unlimited_renewal_notices_unsent_idx")
      .on(t.kind, t.updatedAt)
      .where(sql`${t.state} <> 'sent'`),
    check(
      "unlimited_renewal_notices_kind_check",
      sql`${t.kind} in (${quotedSqlList(unlimitedRenewalNoticeKinds)})`
    ),
    check(
      "unlimited_renewal_notices_state_check",
      sql`${t.state} in (${quotedSqlList(unlimitedRenewalNoticeStates)})
        and (${t.state} = 'sending') = (${t.claimToken} is not null)
        and (${t.state} = 'sending') = (${t.claimExpiresAt} is not null)
        and (${t.state} = 'sent') = (${t.sentAt} is not null)`
    ),
    check(
      "unlimited_renewal_notices_attempt_count_check",
      sql`${t.attemptCount} >= 0`
    ),
  ]
);
