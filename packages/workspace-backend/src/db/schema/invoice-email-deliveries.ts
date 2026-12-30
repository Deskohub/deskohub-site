import type { EmailDeliveryId } from "@deskohub/email";
import type {
  InvoiceEmailDeliveryAudience,
  InvoiceEmailDeliveryFailureCode,
  InvoiceEmailDeliveryState,
} from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { postgresUuidV7 } from "../uuid-v7";
import { invoices } from "./invoices";
import { quotedSqlList } from "./sql-list";

export const invoiceEmailDeliveryAudiences = ["customer", "internal"] as const;
export const invoiceEmailDeliveryStates = [
  "processing",
  "accepted",
  "failed",
] as const;

/**
 * The columns both invoice delivery ledgers share: one row per invoice and
 * audience, claimed and settled by `makeInvoiceDeliveryLedger`. Each table
 * adds the `invoiceId` its deliveries belong to.
 */
export const invoiceDeliveryColumns = () => ({
  id: text("id").primaryKey().default(postgresUuidV7),
  audience: text("audience").notNull().$type<InvoiceEmailDeliveryAudience>(),
  state: text("state").notNull().$type<InvoiceEmailDeliveryState>(),
  attemptCount: integer("attempt_count").notNull(),
  providerDeliveryId: text("provider_delivery_id").$type<EmailDeliveryId>(),
  failureCode: text("failure_code").$type<InvoiceEmailDeliveryFailureCode>(),
  acceptedAt: instant("accepted_at"),
  createdAt: instant("created_at").notNull().default(sql`now()`),
  updatedAt: instant("updated_at").notNull().default(sql`now()`),
});

/** The checks and indexes of an invoice delivery ledger, named after it. */
export const invoiceDeliveryConstraints = (
  tableName: string,
  t: Readonly<
    Record<keyof ReturnType<typeof invoiceDeliveryColumns>, AnyPgColumn>
  >,
  target: { readonly column: AnyPgColumn; readonly indexSlug: string }
) => [
  check(
    `${tableName}_audience_check`,
    sql`${t.audience} in (${quotedSqlList(invoiceEmailDeliveryAudiences)})`
  ),
  check(
    `${tableName}_state_check`,
    sql`${t.state} in (${quotedSqlList(invoiceEmailDeliveryStates)})`
  ),
  check(`${tableName}_attempt_count_check`, sql`${t.attemptCount} > 0`),
  check(
    `${tableName}_accepted_check`,
    sql`${t.state} <> 'accepted' or (${t.providerDeliveryId} is not null and ${t.acceptedAt} is not null and ${t.failureCode} is null)`
  ),
  check(
    `${tableName}_failed_check`,
    sql`${t.state} <> 'failed' or ${t.failureCode} is not null`
  ),
  uniqueIndex(`${tableName}_${target.indexSlug}_audience_unique_idx`).on(
    target.column,
    t.audience
  ),
  index(`${tableName}_state_updated_idx`).on(t.state, t.updatedAt),
];

export const invoiceEmailDeliveries = pgTable(
  "invoice_email_deliveries",
  {
    ...invoiceDeliveryColumns(),
    invoiceId: text("invoice_id")
      .notNull()
      .$type<InvoiceId>()
      .references(() => invoices.id),
  },
  (t) =>
    invoiceDeliveryConstraints("invoice_email_deliveries", t, {
      column: t.invoiceId,
      indexSlug: "invoice",
    })
);
