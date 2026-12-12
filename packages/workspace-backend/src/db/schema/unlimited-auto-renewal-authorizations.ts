import type { NexiContractId, NexiOrderId } from "@deskohub/nexi";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { sql } from "drizzle-orm";
import { check, date, integer, pgTable, text } from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { orders } from "./orders";
import { paymentAttempts } from "./payment-attempts";

export const unlimitedAutoRenewalAuthorizations = pgTable(
  "unlimited_auto_renewal_authorizations",
  {
    paymentAttemptId: text("payment_attempt_id")
      .primaryKey()
      .$type<PaymentAttemptId>()
      .references(() => paymentAttempts.id, { onDelete: "cascade" }),
    // Null on historic consent-only purchases. Those never authorize a charge.
    providerContractId: text("provider_contract_id").$type<NexiContractId>(),
    latestCardOrderId: text("latest_card_order_id").$type<NexiOrderId>(),
    // A committed successor is never submitted again, even after a timeout.
    scheduledOrderId: text("scheduled_order_id")
      .unique()
      .$type<OrderId>()
      .references(() => orders.id),
    failureNoticeSentAt: instant("failure_notice_sent_at"),
    holderVersion: integer("holder_version").notNull(),
    nextRenewalOn: date("next_renewal_on", { mode: "string" })
      .notNull()
      .$type<PlainDate>(),
    amountValue: integer("amount_value").notNull(),
    amountExponent: integer("amount_exponent").notNull(),
    currency: text("currency").notNull(),
    termsPath: text("terms_path").notNull(),
    termsHash: text("terms_hash").notNull(),
    quoteFingerprint: text("quote_fingerprint").notNull(),
    acceptedAt: instant("accepted_at").notNull(),
    cancelledAt: instant("cancelled_at"),
    prepaidSuccessorOrderId: text("prepaid_successor_order_id")
      .$type<OrderId>()
      .references(() => orders.id),
  },
  (t) => [
    check(
      "unlimited_auto_renewal_amount_check",
      sql`${t.amountValue} > 0 and ${t.amountExponent} >= 0 and ${t.currency} ~ '^[A-Z]{3}$'`
    ),
    check(
      "unlimited_auto_renewal_evidence_check",
      sql`${t.termsHash} ~ '^[0-9a-f]{64}$' and ${t.quoteFingerprint} ~ '^[0-9a-f]{64}$'`
    ),
    check(
      "unlimited_auto_renewal_stop_check",
      sql`${t.cancelledAt} is null or ${t.prepaidSuccessorOrderId} is null`
    ),
  ]
);
