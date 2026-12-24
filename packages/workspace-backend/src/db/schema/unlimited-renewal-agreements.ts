import type { NexiContractId, NexiOrderId } from "@deskohub/nexi";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  date,
  index,
  integer,
  pgTable,
  text,
} from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { postgresUuidV7 } from "../uuid-v7";
import { customerAccounts } from "./customer-accounts";
import { orders } from "./orders";
import { passPurchases } from "./pass-purchases";
import { paymentAttempts } from "./payment-attempts";
import { quotedSqlList } from "./sql-list";

/**
 * Why an agreement ended. `not-renewed` is Workspace's side: the pass could
 * not be renewed on its day, and nothing the customer did caused it.
 */
export const unlimitedRenewalEndReasons = [
  "customer",
  "replaced",
  "staff",
  "withdrawn",
  "account-closed",
  "payment-failed",
  "not-renewed",
] as const;
export type UnlimitedRenewalEndReason =
  (typeof unlimitedRenewalEndReasons)[number];

/** What kept a renewal from being charged at its last try. */
export const unlimitedRenewalProblems = [
  "reminder-not-sent",
  "pass-changed",
  "checkout-open",
  "terms-or-price-changed",
  "billing-incomplete",
  "card-missing",
  "desk-unavailable",
  "dotypos-unavailable",
  "refunded",
  "other",
] as const;
export type UnlimitedRenewalProblem = (typeof unlimitedRenewalProblems)[number];

/**
 * One customer's agreement to renew an Unlimited pass automatically. The
 * agreement moves from pass to pass, so ending it once ends it for every pass
 * that would follow. What the customer accepted is written once.
 */
export const unlimitedRenewalAgreements = pgTable(
  "unlimited_renewal_agreements",
  {
    id: text("id").primaryKey().default(postgresUuidV7),
    accountId: text("account_id")
      .notNull()
      .$type<CustomerAccountId>()
      .references(() => customerAccounts.id),
    /** The payment the customer accepted the renewal with. */
    acceptedAttemptId: text("accepted_attempt_id")
      .notNull()
      .unique()
      .$type<PaymentAttemptId>()
      .references(() => paymentAttempts.id, { onDelete: "cascade" }),
    providerContractId: text("provider_contract_id")
      .notNull()
      .$type<NexiContractId>(),
    latestCardOrderId: text("latest_card_order_id").$type<NexiOrderId>(),
    amountValue: integer("amount_value").notNull(),
    amountExponent: integer("amount_exponent").notNull(),
    currency: text("currency").notNull(),
    termsPath: text("terms_path").notNull(),
    termsHash: text("terms_hash").notNull(),
    quoteFingerprint: text("quote_fingerprint").notNull(),
    acceptedAt: instant("accepted_at").notNull(),
    /** The pass that renews next. Null until the first pass is paid for and active. */
    currentPassId: text("current_pass_id")
      .unique()
      .$type<OrderId>()
      .references((): AnyPgColumn => passPurchases.id),
    nextRenewalOn: date("next_renewal_on", { mode: "string" })
      .notNull()
      .$type<PlainDate>(),
    /** The order of the renewal under way. Only this order may be charged. */
    renewalOrderId: text("renewal_order_id")
      .unique()
      .$type<OrderId>()
      .references(() => orders.id),
    renewalTriedAt: instant("renewal_tried_at"),
    renewalProblem: text("renewal_problem").$type<UnlimitedRenewalProblem>(),
    /** Set in the transaction that admits the one charge of `renewalOrderId`. */
    chargeStartedAt: instant("charge_started_at"),
    endedAt: instant("ended_at"),
    endReason: text("end_reason").$type<UnlimitedRenewalEndReason>(),
  },
  (t) => [
    index("unlimited_renewal_agreements_account_idx").on(t.accountId),
    index("unlimited_renewal_agreements_due_idx")
      .on(t.nextRenewalOn)
      .where(sql`${t.endedAt} is null`),
    check(
      "unlimited_renewal_agreements_amount_check",
      sql`${t.amountValue} > 0 and ${t.amountExponent} >= 0 and ${t.currency} ~ '^[A-Z]{3}$'`
    ),
    check(
      "unlimited_renewal_agreements_evidence_check",
      sql`${t.termsHash} ~ '^[0-9a-f]{64}$' and ${t.quoteFingerprint} ~ '^[0-9a-f]{64}$'`
    ),
    check(
      "unlimited_renewal_agreements_charge_check",
      sql`${t.chargeStartedAt} is null or ${t.renewalOrderId} is not null`
    ),
    check(
      "unlimited_renewal_agreements_end_check",
      sql`(${t.endedAt} is null) = (${t.endReason} is null)
        and ${t.endReason} in (${quotedSqlList(unlimitedRenewalEndReasons)})`
    ),
  ]
);
