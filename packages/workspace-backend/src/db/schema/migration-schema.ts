/**
 * What drizzle-kit generates migrations from: the application's schema, plus
 * the columns and tables that database triggers maintain only for releases
 * that still read them. The application's tables leave them out, so no query
 * can name them, and this module keeps `db:generate` from dropping them:
 *
 * - the second copy of an access grant's start;
 * - the first Nexi event ID column of webhook events;
 * - the two tables that recorded automatic Unlimited renewal per payment,
 *   which releases before `unlimited_renewal_agreements` still query.
 *
 * Delete each replacement or export below in the release that drops its
 * columns, tables and triggers, and this module, pointing drizzle-kit back at
 * `./index`, with the last of them.
 */
import type {
  AlgoPin,
  IgloohomeDeviceId,
  IgloohomePinId,
} from "@deskohub/igloohome";
import type { NexiContractId, NexiOrderId } from "@deskohub/nexi";
import type {
  PaymentAttemptId,
  StoredWebhookEventId,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type {
  ReservationAccessGrantId,
  ReservationAccessGrantState,
} from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { reservationAccessGrantStates } from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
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
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { sensitiveText } from "../sensitive-text";
import { postgresUuidV7 } from "../uuid-v7";
import { orders } from "./orders";
import { paymentAttempts } from "./payment-attempts";
import { quotedSqlList } from "./sql-list";
import {
  type WebhookEventState,
  type WebhookProvider,
  webhookEventStates,
  webhookProviders,
} from "./webhook-events";
import { workspaceReservations } from "./workspace-reservations";

// biome-ignore lint/plugin: every table of the schema, now and later, must reach drizzle-kit, and only a star export lets the names below replace it.
export * from "./index";

/** Kept while releases before `unlimited_renewal_agreements` still query it. */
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

/** Kept while releases before `unlimited_renewal_agreements` still query it. */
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
      .$type<"pending" | "sending" | "sent">()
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

/** Replaces the application's `reservationAccessGrants` from `./index`. */
export const reservationAccessGrants = pgTable(
  "reservation_access_grants",
  {
    id: text("id")
      .primaryKey()
      .default(postgresUuidV7)
      .$type<ReservationAccessGrantId>(),
    workspaceReservationId: text("workspace_reservation_id")
      .notNull()
      .$type<WorkspaceReservationId>()
      .references(() => workspaceReservations.id),
    provider: text("provider").notNull().default("igloohome"),
    credentialType: text("credential_type").notNull().default("algopin_hourly"),
    deviceId: text("device_id").notNull().$type<IgloohomeDeviceId>(),
    state: text("state").notNull().$type<ReservationAccessGrantState>(),
    providerCredentialId: text(
      "provider_credential_id"
    ).$type<IgloohomePinId>(),
    accessCode: sensitiveText("access_code").$type<AlgoPin>(),
    accessName: text("access_name"),
    /** Kept equal to `access_starts_at` by a trigger. */
    reservationStartsAt: instant("reservation_starts_at").notNull(),
    accessStartsAt: instant("access_starts_at").notNull(),
    accessEndsAt: instant("access_ends_at").notNull(),
    provisioningStartedAt: instant("provisioning_started_at"),
    issuedAt: instant("issued_at"),
    failedAt: instant("failed_at"),
    failureCode: text("failure_code"),
    createdAt: instant("created_at").notNull().default(sql`now()`),
    updatedAt: instant("updated_at").notNull().default(sql`now()`),
  },
  (t) => [
    uniqueIndex("reservation_access_grants_reservation_unique_idx").on(
      t.workspaceReservationId
    ),
    index("reservation_access_grants_state_idx").on(t.state, t.updatedAt),
    check(
      "reservation_access_grants_provider_check",
      sql`${t.provider} = 'igloohome' and ${t.credentialType} = 'algopin_hourly'`
    ),
    check(
      "reservation_access_grants_state_check",
      sql`${t.state} in (${quotedSqlList(reservationAccessGrantStates)})`
    ),
    check(
      "reservation_access_grants_interval_check",
      sql`${t.accessEndsAt} > ${t.accessStartsAt}`
    ),
    check(
      "reservation_access_grants_issued_check",
      sql`${t.state} <> 'issued' or (
        ${t.providerCredentialId} is not null
        and ${t.accessCode} is not null
        and ${t.issuedAt} is not null
      )`
    ),
    check(
      "reservation_access_grants_provisioning_check",
      sql`${t.state} <> 'provisioning' or ${t.provisioningStartedAt} is not null`
    ),
    check(
      "reservation_access_grants_expired_check",
      sql`${t.state} <> 'expired' or ${t.accessCode} is null`
    ),
    check(
      "reservation_access_grants_failure_check",
      sql`${t.state} <> 'failed' or (${t.failedAt} is not null and ${t.failureCode} is not null)`
    ),
    check(
      "reservation_access_grants_uncertain_check",
      sql`${t.state} <> 'uncertain' or ${t.failureCode} is not null`
    ),
  ]
);

/** Replaces the application's `webhookEvents` from `./index`. */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: text("id")
      .primaryKey()
      .default(postgresUuidV7)
      .$type<StoredWebhookEventId>(),
    provider: text("provider").notNull().$type<WebhookProvider>(),
    eventId: text("provider_event_id").notNull(),
    firstEventId: text("event_id").unique(),
    paymentAttemptId: text("payment_attempt_id")
      .$type<PaymentAttemptId>()
      .references(() => paymentAttempts.id),
    providerOrderId: text("provider_order_id"),
    receivedAt: instant("received_at").notNull(),
    processedAt: instant("processed_at"),
    state: text("state").notNull().$type<WebhookEventState>(),
    errorCode: text("error_code"),
    createdAt: instant("created_at").notNull().default(sql`now()`),
    updatedAt: instant("updated_at").notNull().default(sql`now()`),
  },
  (t) => [
    check(
      "webhook_events_provider_check",
      sql`${t.provider} in (${quotedSqlList(webhookProviders)})`
    ),
    check(
      "webhook_events_legacy_event_id_check",
      sql`(${t.provider} = 'nexi' and ${t.firstEventId} is not null and ${t.firstEventId} = ${t.eventId}) or (${t.provider} = 'mock' and ${t.firstEventId} is null)`
    ),
    check(
      "webhook_events_state_check",
      sql`${t.state} in (${quotedSqlList(webhookEventStates)})`
    ),
    check(
      "webhook_events_processed_check",
      sql`${t.state} <> 'processed' or ${t.processedAt} is not null`
    ),
    check(
      "webhook_events_failed_check",
      sql`${t.state} <> 'failed' or ${t.errorCode} is not null`
    ),
    uniqueIndex("webhook_events_provider_event_unique_idx").on(
      t.provider,
      t.eventId
    ),
    index("webhook_events_payment_attempt_idx")
      .on(t.paymentAttemptId)
      .where(sql`${t.paymentAttemptId} is not null`),
    index("webhook_events_provider_order_idx")
      .on(t.providerOrderId)
      .where(sql`${t.providerOrderId} is not null`),
    index("webhook_events_state_received_idx").on(t.state, t.receivedAt),
  ]
);
