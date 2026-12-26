/**
 * What drizzle-kit generates migrations from: the application's schema, plus
 * the columns and tables that database triggers maintain only for releases
 * that still read them. The application's tables leave them out, so no query
 * can name them, and this module keeps `db:generate` from dropping them:
 *
 * - the copies of a promotion's fields and customers on discount codes;
 * - the second copy of an access grant's start;
 * - the first Nexi event ID column of webhook events.
 *
 * Delete each replacement below in the release that drops its columns and
 * triggers, and this module, pointing drizzle-kit back at `./index`, with the
 * last of them.
 */
import type { DotyposCustomerId } from "@deskohub/dotypos";
import type {
  AlgoPin,
  IgloohomeDeviceId,
  IgloohomePinId,
} from "@deskohub/igloohome";
import type {
  PaymentAttemptId,
  StoredWebhookEventId,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type {
  CanonicalPromotionCode,
  DiscountCodeId,
  PromotionCodeId,
  StoredDiscountId,
} from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type {
  ReservationAccessGrantId,
  ReservationAccessGrantState,
} from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { reservationAccessGrantStates } from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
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
import { discounts, promotionCodes } from "./discounts";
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

/** Replaces the application's `discountCodes` from `./index`. */
export const discountCodes = pgTable(
  "discount_codes",
  {
    id: text("id").primaryKey().default(postgresUuidV7).$type<DiscountCodeId>(),
    code: sensitiveText("code").notNull().$type<CanonicalPromotionCode>(),
    enabled: boolean("enabled").notNull(),
    validFrom: instant("valid_from"),
    validUntil: instant("valid_until"),
    promotionCodeId: text("promotion_code_id")
      .notNull()
      .unique()
      .$type<PromotionCodeId>(),
    promotionKind: text("promotion_kind")
      .notNull()
      .default("discount")
      .$type<"discount">(),
    discountId: text("discount_id")
      .notNull()
      .$type<StoredDiscountId>()
      .references(() => discounts.id),
    maxUses: integer("max_uses"),
    maxUsesPerCustomer: integer("max_uses_per_customer"),
    /** First Prague reservation start date the code covers, inclusive. */
    serviceDateFrom: date("service_date_from", {
      mode: "string",
    }).$type<PlainDate>(),
    /** Last Prague reservation start date the code covers, inclusive. */
    serviceDateUntil: date("service_date_until", {
      mode: "string",
    }).$type<PlainDate>(),
    createdAt: instant("created_at").notNull().default(sql`now()`),
    updatedAt: instant("updated_at").notNull().default(sql`now()`),
  },
  (t) => [
    uniqueIndex("discount_codes_code_unique_idx").on(t.code),
    index("discount_codes_discount_idx").on(t.discountId),
    foreignKey({
      name: "discount_codes_promotion_fk",
      columns: [t.promotionCodeId, t.promotionKind],
      foreignColumns: [promotionCodes.id, promotionCodes.kind],
    }).onDelete("cascade"),
    check(
      "discount_codes_promotion_kind_check",
      sql`${t.promotionKind} = 'discount'`
    ),
    check(
      "discount_codes_code_check",
      sql`${t.code} ~ '^[A-Z0-9][A-Z0-9_-]{2,63}$'`
    ),
    check(
      "discount_codes_valid_window_check",
      sql`${t.validFrom} is null or ${t.validUntil} is null or ${t.validUntil} > ${t.validFrom}`
    ),
    check(
      "discount_codes_service_date_window_check",
      sql`(${t.serviceDateFrom} is null and ${t.serviceDateUntil} is null) or (${t.serviceDateFrom} is not null and ${t.serviceDateUntil} is not null and ${t.serviceDateUntil} >= ${t.serviceDateFrom})`
    ),
    check(
      "discount_codes_max_uses_check",
      sql`${t.maxUses} is null or ${t.maxUses} > 0`
    ),
    check(
      "discount_codes_max_uses_per_customer_check",
      sql`${t.maxUsesPerCustomer} is null or ${t.maxUsesPerCustomer} > 0`
    ),
  ]
);

export const discountCodeCustomers = pgTable(
  "discount_code_customers",
  {
    codeId: text("code_id")
      .notNull()
      .$type<DiscountCodeId>()
      .references(() => discountCodes.id, { onDelete: "cascade" }),
    dotyposCustomerId: text("dotypos_customer_id")
      .notNull()
      .$type<DotyposCustomerId>(),
  },
  (t) => [
    primaryKey({
      name: "discount_code_customers_pk",
      columns: [t.codeId, t.dotyposCustomerId],
    }),
    check(
      "discount_code_customers_customer_check",
      sql`btrim(${t.dotyposCustomerId}) <> ''`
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
