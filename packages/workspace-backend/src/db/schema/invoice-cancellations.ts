import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { AccountingSnapshotKeyId } from "@deskohub/workspace-domain/features/accounting/accounting-document-snapshot";
import type { CorrectiveDocumentNumber } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import {
  type InvoiceCancellationCause,
  invoiceCancellationCauses,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  type AdministrationSource,
  administrationSources,
} from "@deskohub/workspace-domain/features/administrators/administration-source";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bytea,
  check,
  integer,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { sensitiveText } from "../sensitive-text";
import { authUser } from "./auth";
import {
  invoiceDeliveryColumns,
  invoiceDeliveryConstraints,
} from "./invoice-email-deliveries";
import { invoices } from "./invoices";
import { quotedSqlList } from "./sql-list";

/**
 * An administrator cancelled the invoice. Issued invoices are immutable, so
 * the cancellation lives beside the invoice: one per invoice, never undone.
 * It has no immutability trigger, so the actor's account can be detached when
 * it is deleted.
 */
export const invoiceCancellations = pgTable(
  "invoice_cancellations",
  {
    invoiceId: text("invoice_id")
      .primaryKey()
      .$type<InvoiceId>()
      // Annotated: `invoices.replaces_invoice_id` references this table back.
      .references((): AnyPgColumn => invoices.id),
    cancelledAt: instant("cancelled_at").notNull(),
    cause: text("cause").notNull().$type<InvoiceCancellationCause>(),
    actorAccountId: text("actor_account_id")
      .$type<CustomerAccountId>()
      .references(() => authUser.id, { onDelete: "set null" }),
    /** The account's login email when it cancelled the invoice. */
    actorAccountEmail: sensitiveText("actor_account_email").notNull(),
    source: text("source").notNull().$type<AdministrationSource>(),
  },
  (t) => [
    check(
      "invoice_cancellations_cause_check",
      sql`${t.cause} in (${quotedSqlList(invoiceCancellationCauses)})`
    ),
    check(
      "invoice_cancellations_email_check",
      sql`btrim(${t.actorAccountEmail}) <> ''`
    ),
    check(
      "invoice_cancellations_source_check",
      sql`${t.source} in (${quotedSqlList(administrationSources)})`
    ),
  ]
);

/**
 * The corrective document a cancellation issues, numbered in its own annual
 * series and encrypted like the invoice document. A trigger rejects every
 * update and delete.
 */
export const correctiveDocuments = pgTable(
  "corrective_documents",
  {
    cancelledInvoiceId: text("cancelled_invoice_id")
      .primaryKey()
      .$type<InvoiceId>()
      .references(() => invoiceCancellations.invoiceId),
    documentNumber: text("document_number")
      .notNull()
      .$type<CorrectiveDocumentNumber>(),
    numberingYear: integer("numbering_year").notNull(),
    numberingSequence: integer("numbering_sequence").notNull(),
    keyId: text("key_id").notNull().$type<AccountingSnapshotKeyId>(),
    encryptedDocument: bytea("encrypted_document").notNull(),
    issuedAt: instant("issued_at").notNull(),
  },
  (t) => [
    check(
      "corrective_documents_numbering_sequence_check",
      sql`${t.numberingSequence} > 0`
    ),
    check(
      "corrective_documents_key_id_check",
      sql`${t.keyId} ~ '^[A-Z][A-Z0-9_]{2,31}$'`
    ),
    check(
      "corrective_documents_issued_at_year_check",
      sql`${t.numberingYear} = extract(year from ${t.issuedAt} at time zone 'Europe/Prague')::integer`
    ),
    uniqueIndex("corrective_documents_number_unique_idx").on(t.documentNumber),
    uniqueIndex("corrective_documents_year_sequence_unique_idx").on(
      t.numberingYear,
      t.numberingSequence
    ),
  ]
);

/**
 * The cancellation notice owed to each audience, tracked like
 * `invoice_email_deliveries`: the customer's when the invoice was sent to
 * them, the internal accounting copy always.
 */
export const invoiceCancellationNoticeDeliveries = pgTable(
  "invoice_cancellation_notice_deliveries",
  {
    ...invoiceDeliveryColumns(),
    invoiceId: text("invoice_id")
      .notNull()
      .$type<InvoiceId>()
      .references(() => invoiceCancellations.invoiceId),
  },
  (t) => invoiceDeliveryConstraints("invoice_cancellation_notice_deliveries", t)
);
