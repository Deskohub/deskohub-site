/**
 * What drizzle-kit generates migrations from: the application's schema, plus
 * the copies of a promotion's fields and customers that the database still
 * keeps on discount codes. Database triggers maintain the copies for releases
 * that read them. The application's `discountCodes` leaves them out, so no
 * query can name them, and this module keeps `db:generate` from dropping them.
 *
 * It also keeps the two tables that recorded automatic Unlimited renewal per
 * payment, which releases before `unlimited_renewal_agreements` still query.
 * Drop them once no such release runs.
 *
 * Delete this module, and point drizzle-kit back at `./index`, in the release
 * that drops the last of these.
 */
import type { DotyposCustomerId } from "@deskohub/dotypos";
import type {
  CanonicalPromotionCode,
  DiscountCodeId,
  PromotionCodeId,
  StoredDiscountId,
} from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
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

// biome-ignore lint/plugin: every table of the schema, now and later, must reach drizzle-kit, and only a star export lets the names below replace it.
export * from "./index";
export { unlimitedAutoRenewalAuthorizations } from "./unlimited-auto-renewal-authorizations";
export { unlimitedAutoRenewalReminderDeliveries } from "./unlimited-auto-renewal-reminder-deliveries";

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
