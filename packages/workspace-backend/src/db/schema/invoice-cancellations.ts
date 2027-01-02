import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { AccountingSnapshotKeyId } from "@deskohub/workspace-domain/features/accounting/accounting-document-snapshot";
import type {
  CorrectiveDocumentId,
  CorrectiveDocumentNumber,
} from "@deskohub/workspace-domain/features/accounting/corrective-document";
import {
  type InvoiceCorrectionSource,
  type InvoicePartialCreditCause,
  invoiceCorrectionSources,
  invoicePartialCreditCauses,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  type AdministrationSource,
  administrationSources,
} from "@deskohub/workspace-domain/features/administrators/administration-source";
import type { WithdrawalId } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bytea,
  check,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { instant } from "../instant";
import { sensitiveText } from "../sensitive-text";
import { postgresUuidV7 } from "../uuid-v7";
import { authUser } from "./auth";
import { contractWithdrawals } from "./contract-withdrawals";
import {
  invoiceDeliveryColumns,
  invoiceDeliveryConstraints,
} from "./invoice-email-deliveries";
import { invoices } from "./invoices";
import { quotedSqlList } from "./sql-list";

/**
 * Stored `invoice_cancellations.cause` values kept compatible with previous
 * releases. Customer-withdrawal full cancellations store `"invoice_cancellation"`
 * alongside a non-null `withdrawal_id`, which current readers interpret as
 * `"customer_withdrawal"`.
 */
export const storedInvoiceCancellationCauses = [
  "invoice_cancellation",
  "reservation_cancellation",
] as const;
export type StoredInvoiceCancellationCause =
  (typeof storedInvoiceCancellationCauses)[number];

/**
 * Non-PII placeholder written into `invoice_cancellations.actor_account_email`
 * for customer-withdrawal full cancellations so previous releases' non-empty
 * column check and strict decoders continue reading the row without storing
 * customer login emails.
 */
export const customerWithdrawalCompatibilityActor = "customer-withdrawal";

/**
 * The invoice was cancelled in full by an administrator or by a customer
 * withdrawal. Issued invoices are immutable, so the cancellation lives beside
 * the invoice: one per invoice, never undone. It has no immutability trigger,
 * so the actor's account can be detached when it is deleted. Customer login
 * emails are never stored here: customer withdrawals store a non-null
 * `withdrawal_id` and the fixed `customer-withdrawal` sentinel in
 * `actor_account_email` so previous releases still decode every column.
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
    cause: text("cause").notNull().$type<StoredInvoiceCancellationCause>(),
    actorAccountId: text("actor_account_id")
      .$type<CustomerAccountId>()
      .references(() => authUser.id, { onDelete: "set null" }),
    /**
     * The administrator's login email when they cancelled the invoice, or
     * `customer-withdrawal` when `withdrawal_id` is set.
     */
    actorAccountEmail: sensitiveText("actor_account_email").notNull(),
    source: text("source").notNull().$type<AdministrationSource>(),
    withdrawalId: text("withdrawal_id")
      .$type<WithdrawalId>()
      .references(() => contractWithdrawals.id),
  },
  (t) => [
    check(
      "invoice_cancellations_cause_check",
      sql`${t.cause} in (${quotedSqlList(storedInvoiceCancellationCauses)})`
    ),
    check(
      "invoice_cancellations_email_check",
      sql`btrim(${t.actorAccountEmail}) <> ''`
    ),
    check(
      "invoice_cancellations_source_check",
      sql`${t.source} in (${quotedSqlList(administrationSources)})`
    ),
    uniqueIndex("invoice_cancellations_invoice_withdrawal_unique_idx")
      .on(t.invoiceId, t.withdrawalId)
      .where(sql`${t.withdrawalId} is not null`),
  ]
);

/**
 * The corrective document a full cancellation issues, numbered in its own
 * annual series and encrypted like the invoice document. A trigger rejects
 * every update and delete. New metadata (`event_at`,
 * `prior_corrective_document_numbers`) lives in dedicated immutable columns
 * so `encrypted_document` stays strictly readable by previous releases.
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
    /** Accounting event date when different from issue date (e.g. withdrawal submittedAt or staff event date). */
    eventAt: instant("event_at"),
    /** Recorded refund instant when the credited amount was already refunded at issuance. */
    refundedAt: instant("refunded_at"),
    /** Ordered prior partial credit note numbers already applied against the invoice. */
    priorCorrectiveDocumentNumbers: text("prior_corrective_document_numbers")
      .$type<CorrectiveDocumentNumber>()
      .array(),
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
  (t) =>
    invoiceDeliveryConstraints("invoice_cancellation_notice_deliveries", t, {
      column: t.invoiceId,
      indexSlug: "invoice",
    })
);

/**
 * Partial credit notes reducing an issued invoice without cancelling it in
 * full, numbered from the same annual `WS-OD-YYYY-NNNNNN` series as full
 * cancellations. A trigger rejects every delete and every update except
 * detaching `actor_account_id` to null when that account is deleted.
 */
export const invoicePartialCredits = pgTable(
  "invoice_partial_credits",
  {
    id: text("id")
      .primaryKey()
      .default(postgresUuidV7)
      .$type<CorrectiveDocumentId>(),
    invoiceId: text("invoice_id")
      .notNull()
      .$type<InvoiceId>()
      .references(() => invoices.id),
    documentNumber: text("document_number")
      .notNull()
      .$type<CorrectiveDocumentNumber>(),
    numberingYear: integer("numbering_year").notNull(),
    numberingSequence: integer("numbering_sequence").notNull(),
    /** Exact positive decimal amount credited off the invoice (e.g. `"250.00"`). */
    creditedAmount: text("credited_amount").notNull(),
    currency: text("currency").notNull(),
    cause: text("cause").notNull().$type<InvoicePartialCreditCause>(),
    source: text("source").notNull().$type<InvoiceCorrectionSource>(),
    actorAccountId: text("actor_account_id")
      .$type<CustomerAccountId>()
      .references(() => authUser.id, { onDelete: "set null" }),
    /**
     * The administrator's login email when they issued the partial credit;
     * null when a customer withdrawal triggered it.
     */
    actorAccountEmail: sensitiveText("actor_account_email"),
    withdrawalId: text("withdrawal_id")
      .$type<WithdrawalId>()
      .references(() => contractWithdrawals.id),
    /** Optional caller idempotency key for staff-initiated partial credits. */
    requestId: text("request_id"),
    keyId: text("key_id").notNull().$type<AccountingSnapshotKeyId>(),
    encryptedDocument: bytea("encrypted_document").notNull(),
    issuedAt: instant("issued_at").notNull(),
    /** Recorded refund instant when the credited amount was already refunded at issuance. */
    refundedAt: instant("refunded_at"),
  },
  (t) => [
    check(
      "invoice_partial_credits_numbering_sequence_check",
      sql`${t.numberingSequence} > 0`
    ),
    check(
      "invoice_partial_credits_key_id_check",
      sql`${t.keyId} ~ '^[A-Z][A-Z0-9_]{2,31}$'`
    ),
    check(
      "invoice_partial_credits_issued_at_year_check",
      sql`${t.numberingYear} = extract(year from ${t.issuedAt} at time zone 'Europe/Prague')::integer`
    ),
    check(
      "invoice_partial_credits_amount_check",
      sql`${t.creditedAmount} ~ '^[0-9]+(\\.[0-9]{1,2})?$' and (${t.creditedAmount})::numeric > 0`
    ),
    check(
      "invoice_partial_credits_currency_check",
      sql`${t.currency} ~ '^[A-Z]{3}$'`
    ),
    check(
      "invoice_partial_credits_cause_check",
      sql`${t.cause} in (${quotedSqlList(invoicePartialCreditCauses)})`
    ),
    check(
      "invoice_partial_credits_source_check",
      sql`${t.source} in (${quotedSqlList(invoiceCorrectionSources)})`
    ),
    check(
      "invoice_partial_credits_email_check",
      sql`(${t.source} = 'customer-withdrawal' and ${t.actorAccountEmail} is null) or (${t.source} <> 'customer-withdrawal' and ${t.actorAccountEmail} is not null and btrim(${t.actorAccountEmail}) <> '')`
    ),
    check(
      "invoice_partial_credits_withdrawal_check",
      sql`(${t.source} = 'customer-withdrawal' and ${t.cause} = 'customer_withdrawal' and ${t.withdrawalId} is not null and ${t.requestId} is null) or (${t.source} <> 'customer-withdrawal' and ${t.cause} = 'partial_credit' and ${t.withdrawalId} is null)`
    ),
    check(
      "invoice_partial_credits_request_id_check",
      sql`${t.requestId} is null or btrim(${t.requestId}) <> ''`
    ),
    uniqueIndex("invoice_partial_credits_number_unique_idx").on(
      t.documentNumber
    ),
    uniqueIndex("invoice_partial_credits_year_sequence_unique_idx").on(
      t.numberingYear,
      t.numberingSequence
    ),
    index("invoice_partial_credits_invoice_issued_idx").on(
      t.invoiceId,
      t.issuedAt
    ),
    uniqueIndex("invoice_partial_credits_invoice_withdrawal_unique_idx")
      .on(t.invoiceId, t.withdrawalId)
      .where(sql`${t.withdrawalId} is not null`),
    uniqueIndex("invoice_partial_credits_invoice_request_unique_idx")
      .on(t.invoiceId, t.requestId)
      .where(sql`${t.requestId} is not null`),
  ]
);

/**
 * The partial credit note notice owed to each audience, tracked like
 * `invoice_cancellation_notice_deliveries`.
 */
export const invoicePartialCreditNoticeDeliveries = pgTable(
  "invoice_partial_credit_notice_deliveries",
  {
    ...invoiceDeliveryColumns(),
    partialCreditId: text("partial_credit_id")
      .notNull()
      .$type<CorrectiveDocumentId>()
      .references(() => invoicePartialCredits.id),
  },
  (t) =>
    invoiceDeliveryConstraints("invoice_partial_credit_notice_deliveries", t, {
      column: t.partialCreditId,
      indexSlug: "credit",
    })
);
