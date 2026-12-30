import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  type AdministrationSource,
  administrationSources,
} from "@deskohub/workspace-domain/features/administrators/administration-source";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { sql } from "drizzle-orm";
import { check, date, pgTable, text } from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { sensitiveText } from "../sensitive-text";
import { authUser } from "./auth";
import { invoices } from "./invoices";
import { quotedSqlList } from "./sql-list";

/**
 * An administrator recorded that a manual invoice issued as unpaid was paid.
 * Issued invoices are immutable, so the payment lives beside the invoice. One
 * payment per invoice; an invoice issued as paid states it in its document.
 */
export const invoicePayments = pgTable(
  "invoice_payments",
  {
    invoiceId: text("invoice_id")
      .primaryKey()
      .$type<InvoiceId>()
      .references(() => invoices.id),
    /** The Prague calendar date the customer paid on. */
    paidOn: date("paid_on", { mode: "string" }).notNull().$type<PlainDate>(),
    recordedAt: instant("recorded_at").notNull(),
    actorAccountId: text("actor_account_id")
      .$type<CustomerAccountId>()
      .references(() => authUser.id, { onDelete: "set null" }),
    /** The account's login email when it recorded the payment. */
    actorAccountEmail: sensitiveText("actor_account_email").notNull(),
    source: text("source").notNull().$type<AdministrationSource>(),
  },
  (t) => [
    check(
      "invoice_payments_email_check",
      sql`btrim(${t.actorAccountEmail}) <> ''`
    ),
    check(
      "invoice_payments_source_check",
      sql`${t.source} in (${quotedSqlList(administrationSources)})`
    ),
  ]
);
