import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import {
  type MarketingConsentGrantSource,
  marketingConsentGrantSources,
} from "@deskohub/workspace-domain/features/legal/marketing-consent-grant-source";
import { sql } from "drizzle-orm";
import { check, index, pgTable, text } from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { postgresUuidV7 } from "../uuid-v7";
import { quotedSqlList } from "./sql-list";

/**
 * Each customer's current marketing consent, the one that decides whether
 * they may be emailed. A trigger copies the row to
 * `customer_replaced_marketing_consents` before a new grant replaces it.
 */
export const customerMarketingConsents = pgTable(
  "customer_marketing_consents",
  {
    dotyposCustomerId: text("dotypos_customer_id")
      .primaryKey()
      .$type<DotyposCustomerId>(),
    documentHash: text("document_hash").notNull(),
    locale: text("locale").notNull().$type<Locale>(),
    grantedAt: instant("granted_at").notNull(),
    withdrawnAt: instant("withdrawn_at"),
    /**
     * Where the current grant was given. NULL marks grants recorded before the
     * source was persisted, whose source is unknown.
     */
    grantSource: text("grant_source").$type<MarketingConsentGrantSource>(),
  },
  (t) => [
    check(
      "customer_marketing_consents_customer_check",
      sql`btrim(${t.dotyposCustomerId}) <> ''`
    ),
    check(
      "customer_marketing_consents_locale_check",
      sql`${t.locale} in (${quotedSqlList(supportedLocales)})`
    ),
    check(
      "customer_marketing_consents_withdrawal_check",
      sql`${t.withdrawnAt} is null or ${t.withdrawnAt} >= ${t.grantedAt}`
    ),
    check(
      "customer_marketing_consents_grant_source_check",
      sql`${t.grantSource} is null or ${t.grantSource} in (${quotedSqlList(marketingConsentGrantSources)})`
    ),
  ]
);

/**
 * Proof of the consents a later grant replaced, each as it stood when it was
 * replaced. Only the database writes it: the trigger on
 * `customer_marketing_consents` copies the old row in the replacing statement,
 * so no writer can replace a consent without keeping it. Rows never change and
 * are deleted once their retention ends. The copied values carry no checks of
 * their own, since the current row's already admitted them and a failed copy
 * would refuse the new grant.
 */
export const customerReplacedMarketingConsents = pgTable(
  "customer_replaced_marketing_consents",
  {
    id: text("id").primaryKey().default(postgresUuidV7),
    dotyposCustomerId: text("dotypos_customer_id")
      .notNull()
      .$type<DotyposCustomerId>(),
    documentHash: text("document_hash").notNull(),
    locale: text("locale").notNull().$type<Locale>(),
    grantedAt: instant("granted_at").notNull(),
    /** NULL when the customer renewed the consent without withdrawing it. */
    withdrawnAt: instant("withdrawn_at"),
    grantSource: text("grant_source").$type<MarketingConsentGrantSource>(),
    /** When the grant that replaced this consent was given. */
    replacedAt: instant("replaced_at").notNull(),
  },
  (t) => [
    index("customer_replaced_marketing_consents_customer_idx").on(
      t.dotyposCustomerId,
      t.replacedAt
    ),
  ]
);
