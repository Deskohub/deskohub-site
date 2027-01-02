import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
} from "@deskohub/dotypos/types";
import type { CorrectiveDocumentNumber } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { getInvoiceNumberSearchParts } from "@deskohub/workspace-domain/features/accounting/invoice";
import type {
  InvoiceCancellationCause,
  InvoiceCancellationFact,
  InvoicePartialCreditFact,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import {
  type InvoiceId,
  invoiceIdSchema,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect, Option, Schema } from "effect";
import {
  WorkspaceDatabase,
  workspaceStatementConcurrency,
} from "../../db/database.service";
import { equalsAny } from "../../db/equals-any";
import {
  accountingDocumentSnapshots,
  correctiveDocuments,
  customerAccounts,
  invoiceArchives,
  invoiceCancellations,
  invoicePartialCredits,
  invoicePayments,
  invoices,
  manualInvoiceActors,
  passPurchases,
  paymentAttempts,
} from "../../db/schema";
import { authUser } from "../../db/schema/auth";
import {
  readLimitSentinel,
  requireWithinReadLimit,
} from "../../shared/backend/read-limit";
import {
  type InvoiceDocument,
  invoiceDocumentSchema,
  isEntryPackInvoiceDocument,
  isLineItemInvoiceDocument,
  isManualInvoiceDocument,
} from "./invoice-document-schema";
import type {
  Invoice,
  InvoicedPass,
  InvoiceMetadata,
  InvoiceSelection,
  ReservationInvoice,
  UnreadableInvoice,
} from "./invoice-record";
import { isVisibleToCustomer } from "./invoice-visibility-sql";
import {
  type AccountingRecordReference,
  AccountingRecordUnavailable,
  sealedAccountingJson,
} from "./sealed-accounting-json";

/** Issued invoice documents, sealed beside their numbering and sources. */
export const sealedInvoiceDocuments = sealedAccountingJson({
  label: "Invoice",
  table: invoices,
  keyId: invoices.keyId,
  ciphertext: invoices.encryptedDocument,
  plaintext: {
    id: invoices.id,
    workspaceReservationId: invoices.workspaceReservationId,
    paymentAttemptId: invoices.paymentAttemptId,
    dotyposCustomerId: invoices.dotyposCustomerId,
    invoiceNumber: invoices.invoiceNumber,
    issuedAt: invoices.issuedAt,
  },
  encode: (document: InvoiceDocument) => document,
  schema: invoiceDocumentSchema,
});

/**
 * Reads and decrypts stored invoices for `InvoiceRepository`. The listings
 * load every invoice side by side, which no file that opens transactions may
 * state, so they live apart from the repository's issuance transactions.
 * Customer reads filter by the Dotypos customer in the same SQL that
 * decrypts, so no other customer's document is ever decrypted.
 */
export const makeInvoiceReads = Effect.gen(function* () {
  const { db } = yield* WorkspaceDatabase;
  const sealedDocuments = yield* sealedInvoiceDocuments;

  const readPartialCreditsForInvoices = (invoiceIds: readonly InvoiceId[]) =>
    invoiceIds.length === 0
      ? Effect.succeed(
          new Map<InvoiceId, readonly InvoicePartialCreditFact[]>()
        )
      : db
          .select({
            id: invoicePartialCredits.id,
            invoiceId: invoicePartialCredits.invoiceId,
            documentNumber: invoicePartialCredits.documentNumber,
            issuedAt: invoicePartialCredits.issuedAt,
            creditedAmount: invoicePartialCredits.creditedAmount,
            currency: invoicePartialCredits.currency,
            cause: invoicePartialCredits.cause,
          })
          .from(invoicePartialCredits)
          .where(inArray(invoicePartialCredits.invoiceId, invoiceIds))
          .orderBy(
            asc(invoicePartialCredits.issuedAt),
            asc(invoicePartialCredits.documentNumber)
          )
          .pipe(
            Effect.map((rows) => {
              const grouped = new Map<
                InvoiceId,
                readonly InvoicePartialCreditFact[]
              >();
              for (const { invoiceId, ...fact } of rows) {
                const list = grouped.get(invoiceId);
                grouped.set(invoiceId, list ? [...list, fact] : [fact]);
              }
              return grouped;
            })
          );

  /**
   * The cancellation, archive, payment and chain links of the first invoice the
   * selector matches, beside its unencrypted numbering. Decrypts nothing.
   */
  const readStanding = (where: SQL) =>
    db
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        issuedAt: invoices.issuedAt,
        replacesInvoiceId: invoices.replacesInvoiceId,
        replacedByInvoiceId: successor.id,
        cancelledAt: invoiceCancellations.cancelledAt,
        cancellationCause: invoiceCancellations.cause,
        cancellationWithdrawalId: invoiceCancellations.withdrawalId,
        correctiveDocumentNumber: correctiveDocuments.documentNumber,
        archivedAt: invoiceArchives.archivedAt,
        paidOn: invoicePayments.paidOn,
      })
      .from(invoices)
      .leftJoin(
        invoiceCancellations,
        eq(invoiceCancellations.invoiceId, invoices.id)
      )
      .leftJoin(
        correctiveDocuments,
        eq(correctiveDocuments.cancelledInvoiceId, invoices.id)
      )
      .leftJoin(invoiceArchives, eq(invoiceArchives.invoiceId, invoices.id))
      .leftJoin(invoicePayments, eq(invoicePayments.invoiceId, invoices.id))
      .leftJoin(successor, eq(successor.replacesInvoiceId, invoices.id))
      .where(where)
      .limit(1);

  /**
   * Reads the standing of the first invoice the selector matches, then opens
   * that row's document while the selector still matches it. `moved` when the
   * row stopped matching in between, as when a live invoice is cancelled.
   */
  const loadMatchingInvoice = Effect.fn(
    "InvoiceRepository.loadMatchingInvoice"
  )(function* (input: {
    readonly where: SQL;
    readonly reference: AccountingRecordReference;
  }) {
    const [standing] = yield* readStanding(input.where);

    if (!standing) return null;

    // The row whose standing was read, while it still matches: by now the
    // selector could match another row, encrypted under another key, or none.
    const opened = yield* sealedDocuments
      .open({
        reference: input.reference,
        // `and` of defined conditions is never undefined; `false` fails closed.
        where: and(eq(invoices.id, standing.id), input.where) ?? sql`false`,
      })
      .pipe(
        Effect.catchTag("AccountingRecordUnavailable", (cause) =>
          cause.operation === "load" ? Effect.succeed(null) : Effect.fail(cause)
        )
      );

    // Invoices are never deleted, so the row stopped matching.
    if (!opened) return "moved" as const;

    const { value: document, plaintext: row } = opened;
    yield* validateStoredInvoice({ row, document });
    const id = invoiceIdSchema.make(row.id);
    const partialCredits =
      (yield* readPartialCreditsForInvoices([id])).get(id) ?? [];

    return {
      id,
      workspaceReservationId: row.workspaceReservationId,
      paymentAttemptId: row.paymentAttemptId,
      dotyposCustomerId: row.dotyposCustomerId,
      invoiceNumber: document.invoiceNumber,
      issuedAt: row.issuedAt,
      document,
      recordedPayment: standing.paidOn ? { paidOn: standing.paidOn } : null,
      cancellation: yield* toCancellationFact(standing, input.reference),
      partialCredits,
      archivedAt: standing.archivedAt,
      replacesInvoiceId: standing.replacesInvoiceId,
      replacedByInvoiceId: standing.replacedByInvoiceId
        ? invoiceIdSchema.make(standing.replacedByInvoiceId)
        : null,
    } satisfies Invoice;
  });

  /**
   * The invoice the selector matches, read consistently: its cancellation,
   * archive and chain links are those of the matching row. A row that stops
   * matching while it loads is looked up once more, then reads as `null`.
   */
  const loadInvoice = Effect.fn("InvoiceRepository.loadInvoice")(
    function* (input: {
      readonly where: SQL;
      readonly reference: AccountingRecordReference;
    }) {
      const first = yield* loadMatchingInvoice(input);
      if (first !== "moved") return first;
      const second = yield* loadMatchingInvoice(input);
      return second === "moved" ? null : second;
    }
  );

  const findById = Effect.fn("InvoiceRepository.findById")(
    (invoiceId: string) => {
      const id = invoiceIdSchema.make(invoiceId);
      return loadInvoice({
        where: eq(invoices.id, id),
        reference: { type: "invoiceId", id },
      });
    }
  );

  /**
   * The payment attempt's invoice that is not cancelled. A reservation's
   * invoices form one replacement chain, so it has at most one.
   */
  const findLiveByPaymentAttemptId = Effect.fn(
    "InvoiceRepository.findLiveByPaymentAttemptId"
  )((paymentAttemptId: string) => {
    const id = paymentAttemptIdSchema.make(paymentAttemptId);
    return loadInvoice({
      where:
        and(eq(invoices.paymentAttemptId, id), isUncancelled) ?? sql`false`,
      reference: { type: "paymentAttemptId", id },
    }).pipe(Effect.map(asReservationInvoice));
  });

  /**
   * The payment attempt's latest invoice in its replacement chain, cancelled
   * or not: no later invoice of the attempt replaces it.
   */
  const findLatestByPaymentAttemptId = Effect.fn(
    "InvoiceRepository.findLatestByPaymentAttemptId"
  )((paymentAttemptId: string) => {
    const id = paymentAttemptIdSchema.make(paymentAttemptId);
    return loadInvoice({
      where:
        and(eq(invoices.paymentAttemptId, id), isAttemptChainTail) ??
        sql`false`,
      reference: { type: "paymentAttemptId", id },
    }).pipe(Effect.map(asReservationInvoice));
  });

  /** The reservation's invoice that is not cancelled; at most one exists. */
  const findLiveByReservationId = Effect.fn(
    "InvoiceRepository.findLiveByReservationId"
  )((reservationId: WorkspaceReservationId) =>
    loadInvoice({
      where:
        and(
          eq(invoices.workspaceReservationId, reservationId),
          isUncancelled
        ) ?? sql`false`,
      reference: { type: "workspaceReservationId", id: reservationId },
    }).pipe(Effect.map(asReservationInvoice))
  );

  /**
   * The tail of the reservation's replacement chain: its latest invoice,
   * cancelled or not.
   */
  const findLatestByReservationId = Effect.fn(
    "InvoiceRepository.findLatestByReservationId"
  )((reservationId: WorkspaceReservationId) =>
    loadInvoice({
      where:
        and(eq(invoices.workspaceReservationId, reservationId), isChainTail) ??
        sql`false`,
      reference: { type: "workspaceReservationId", id: reservationId },
    }).pipe(Effect.map(asReservationInvoice))
  );

  /** The invoices a selection matches by their unencrypted columns, newest first. */
  const findIds = Effect.fn("InvoiceRepository.findIds")(
    ({
      customerId,
      excludeArchived,
      ids,
      maybeUnpaid,
      number,
      passId,
      reservationId,
    }: InvoiceSelection = {}) =>
      db
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            number === undefined
              ? undefined
              : or(
                  ...getInvoiceNumberSearchParts(number).map(
                    (part) =>
                      sql`strpos(lower(${invoices.invoiceNumber}), lower(${part})) > 0`
                  )
                ),
            customerId === undefined
              ? undefined
              : eq(
                  invoices.dotyposCustomerId,
                  DotyposCustomerIdSchema.make(customerId)
                ),
            reservationId === undefined
              ? undefined
              : eq(
                  invoices.workspaceReservationId,
                  workspaceReservationIdSchema.make(reservationId)
                ),
            passId === undefined
              ? undefined
              : inArray(
                  invoices.paymentAttemptId,
                  db
                    .select({ id: paymentAttempts.id })
                    .from(paymentAttempts)
                    .where(
                      eq(paymentAttempts.orderId, orderIdSchema.make(passId))
                    )
                ),
            ids && equalsAny(invoices.id, ids),
            excludeArchived
              ? notExists(
                  db
                    .select({ id: invoiceArchives.invoiceId })
                    .from(invoiceArchives)
                    .where(eq(invoiceArchives.invoiceId, invoices.id))
                )
              : undefined,
            maybeUnpaid
              ? and(
                  isNull(invoices.paymentAttemptId),
                  notExists(
                    db
                      .select({ id: invoicePayments.invoiceId })
                      .from(invoicePayments)
                      .where(eq(invoicePayments.invoiceId, invoices.id))
                  )
                )
              : undefined
          )
        )
        .orderBy(desc(invoices.issuedAt), asc(invoices.id))
        .pipe(
          Effect.map((rows) => rows.map(({ id }) => invoiceIdSchema.make(id)))
        )
  );

  const list = Effect.fn("InvoiceRepository.list")(function* (
    selection?: InvoiceSelection
  ) {
    const ids = yield* findIds(selection);
    // ponytail: decrypting the small invoice ledger in-process keeps one
    // repository path; add SQL pagination when the ledger is measurably large.
    const loaded = yield* Effect.flatMap(
      workspaceStatementConcurrency,
      (concurrency) =>
        Effect.all(
          ids.map((id) => findById(id)),
          { concurrency }
        )
    );
    return loaded.filter((invoice) => invoice !== null);
  });

  /** The invoice's unencrypted columns and standing, for one whose document cannot be opened. */
  const readUnreadable = Effect.fn("InvoiceRepository.readUnreadable")(
    function* (id: InvoiceId) {
      const [standing] = yield* readStanding(eq(invoices.id, id));
      if (!standing) return null;
      const partialCredits =
        (yield* readPartialCreditsForInvoices([id])).get(id) ?? [];
      return {
        id,
        invoiceNumber: standing.invoiceNumber,
        issuedAt: standing.issuedAt,
        cancellation: yield* toCancellationFact(standing, {
          type: "invoiceId",
          id,
        }),
        partialCredits,
        archivedAt: standing.archivedAt,
        replacesInvoiceId: standing.replacesInvoiceId,
        replacedByInvoiceId: standing.replacedByInvoiceId
          ? invoiceIdSchema.make(standing.replacedByInvoiceId)
          : null,
      } satisfies UnreadableInvoice;
    }
  );

  const listWithUnreadable = Effect.fn("InvoiceRepository.listWithUnreadable")(
    function* (selection?: InvoiceSelection) {
      const ids = yield* findIds(selection);
      const loaded = yield* Effect.flatMap(
        workspaceStatementConcurrency,
        (concurrency) =>
          Effect.all(
            ids.map((id) =>
              findById(id).pipe(
                Effect.map((invoice) => invoice && { readable: invoice }),
                // Whatever keeps the document from opening (a foreign key, a
                // missing key, a document that disagrees with its row), the
                // unencrypted columns still name the invoice. A failing database
                // fails the listing: it reports no AccountingRecordUnavailable.
                Effect.catchTag("AccountingRecordUnavailable", () =>
                  readUnreadable(id).pipe(
                    Effect.map((invoice) => invoice && { unreadable: invoice })
                  )
                )
              )
            ),
            { concurrency }
          )
      );
      return {
        readable: loaded.flatMap((entry) =>
          entry && "readable" in entry ? [entry.readable] : []
        ),
        unreadable: loaded.flatMap((entry) =>
          entry && "unreadable" in entry ? [entry.unreadable] : []
        ),
      };
    }
  );

  const findManualIssuerProfileLinks = Effect.fn(
    "InvoiceRepository.findManualIssuerProfileLinks"
  )((invoiceIds: readonly InvoiceId[]) =>
    db
      .select({
        invoiceId: manualInvoiceActors.invoiceId,
        customerId: customerAccounts.dotyposCustomerId,
      })
      .from(manualInvoiceActors)
      .innerJoin(
        customerAccounts,
        eq(manualInvoiceActors.actorAccountId, customerAccounts.id)
      )
      .innerJoin(authUser, eq(customerAccounts.id, authUser.id))
      .where(
        and(
          inArray(manualInvoiceActors.invoiceId, invoiceIds),
          isNull(customerAccounts.deletedAt),
          isNull(authUser.deletionRequestedAt)
        )
      )
      .pipe(
        Effect.map((rows) =>
          rows.flatMap(({ invoiceId, customerId }) =>
            customerId ? [{ invoiceId, customerId }] : []
          )
        )
      )
  );

  /**
   * The passes the invoices bill, by order. An invoice's document names no
   * product, so its pass does.
   */
  const findInvoicedPasses = Effect.fn("InvoiceRepository.findInvoicedPasses")(
    function* (stored: readonly Pick<Invoice, "document">[]) {
      const orderIds = stored.flatMap(({ document }) =>
        isEntryPackInvoiceDocument(document) ? [document.orderId] : []
      );
      const passes =
        orderIds.length === 0
          ? []
          : yield* db
              .select({
                orderId: passPurchases.id,
                product: passPurchases.product,
                status: passPurchases.status,
                validUntil: passPurchases.validUntil,
              })
              .from(passPurchases)
              .where(equalsAny(passPurchases.id, orderIds));
      return new Map<OrderId, InvoicedPass>(
        passes.map(({ orderId, ...pass }) => [orderId, pass])
      );
    }
  );

  const loadCustomerInvoice = (
    dotyposCustomerId: DotyposCustomerId,
    invoiceId: InvoiceId
  ) =>
    loadInvoice({
      // `and` of defined conditions is never undefined; `false` fails closed.
      where:
        and(
          eq(invoices.id, invoiceId),
          eq(invoices.dotyposCustomerId, dotyposCustomerId),
          isVisibleToCustomer()
        ) ?? sql`false`,
      reference: { type: "invoiceId", id: invoiceId },
    });

  /** The customer's issued invoices, newest issue first. */
  const listForCustomer = Effect.fn("InvoiceRepository.listForCustomer")(
    function* (dotyposCustomerId: DotyposCustomerId) {
      const rows = yield* db
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            eq(invoices.dotyposCustomerId, dotyposCustomerId),
            isVisibleToCustomer()
          )
        )
        .orderBy(desc(invoices.issuedAt), desc(invoices.invoiceNumber));
      const loaded = yield* Effect.flatMap(
        workspaceStatementConcurrency,
        (concurrency) =>
          Effect.all(
            rows.map(({ id }) =>
              loadCustomerInvoice(dotyposCustomerId, invoiceIdSchema.make(id))
            ),
            { concurrency }
          )
      );
      return loaded.filter((invoice) => invoice !== null);
    }
  );

  /**
   * The customer's issued invoices, oldest issue first, and no other
   * customer's. Fails with `ReadLimitExceededError` before decrypting any
   * invoice when the customer has more than `limit`.
   */
  const listBoundedForCustomer = Effect.fn(
    "InvoiceRepository.listBoundedForCustomer"
  )(function* (input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly limit: number;
  }) {
    const rows = yield* db
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.dotyposCustomerId, input.dotyposCustomerId),
          isVisibleToCustomer()
        )
      )
      .orderBy(asc(invoices.issuedAt), asc(invoices.id))
      .limit(readLimitSentinel(input.limit));
    const bounded = yield* requireWithinReadLimit(rows, input.limit);
    const loaded = yield* Effect.flatMap(
      workspaceStatementConcurrency,
      (concurrency) =>
        Effect.all(
          bounded.map(({ id }) => {
            const invoiceId = invoiceIdSchema.make(id);
            return loadCustomerInvoice(input.dotyposCustomerId, invoiceId).pipe(
              // The id was just listed for this customer; an invoice that
              // can't be found now fails rather than going missing.
              Effect.flatMap((invoice) =>
                invoice
                  ? Effect.succeed(invoice)
                  : Effect.fail(
                      new AccountingRecordUnavailable({
                        operation: "load",
                        reference: { type: "invoiceId", id: invoiceId },
                        message: "A listed invoice could not be found.",
                      })
                    )
              )
            );
          }),
          { concurrency }
        )
    );
    return loaded;
  });

  /**
   * The customer's invoice metadata, oldest issue first. Selects no document
   * or key column, so nothing is decrypted.
   */
  const listMetadataForCustomer = Effect.fn(
    "InvoiceRepository.listMetadataForCustomer"
  )(function* (input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly limit: number;
  }) {
    const rows = yield* db
      .select({
        invoiceId: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        issuedAt: invoices.issuedAt,
        numberingYear: invoices.numberingYear,
        numberingSequence: invoices.numberingSequence,
        workspaceReservationId: invoices.workspaceReservationId,
        paymentAttemptId: invoices.paymentAttemptId,
        documentSnapshotRecordedAt: accountingDocumentSnapshots.createdAt,
        cancelledAt: invoiceCancellations.cancelledAt,
        cancellationCause: invoiceCancellations.cause,
        cancellationWithdrawalId: invoiceCancellations.withdrawalId,
        correctiveDocumentNumber: correctiveDocuments.documentNumber,
        archivedAt: invoiceArchives.archivedAt,
      })
      .from(invoices)
      .leftJoin(
        accountingDocumentSnapshots,
        eq(
          accountingDocumentSnapshots.paymentAttemptId,
          invoices.paymentAttemptId
        )
      )
      .leftJoin(
        invoiceCancellations,
        eq(invoiceCancellations.invoiceId, invoices.id)
      )
      .leftJoin(
        correctiveDocuments,
        eq(correctiveDocuments.cancelledInvoiceId, invoices.id)
      )
      .leftJoin(invoiceArchives, eq(invoiceArchives.invoiceId, invoices.id))
      .where(
        and(
          eq(invoices.dotyposCustomerId, input.dotyposCustomerId),
          isVisibleToCustomer()
        )
      )
      .orderBy(asc(invoices.issuedAt), asc(invoices.id))
      .limit(readLimitSentinel(input.limit));
    const bounded = yield* requireWithinReadLimit(rows, input.limit);
    const partialCreditsByInvoice = yield* readPartialCreditsForInvoices(
      bounded.map(({ invoiceId }) => invoiceIdSchema.make(invoiceId))
    );
    return yield* Effect.forEach(
      bounded,
      ({
        invoiceId,
        cancelledAt,
        cancellationCause,
        cancellationWithdrawalId,
        correctiveDocumentNumber,
        ...row
      }): Effect.Effect<InvoiceMetadata, AccountingRecordUnavailable> => {
        const id = invoiceIdSchema.make(invoiceId);
        return toCancellationFact(
          {
            cancelledAt,
            cancellationCause,
            cancellationWithdrawalId,
            correctiveDocumentNumber,
          },
          { type: "invoiceId", id }
        ).pipe(
          Effect.map((cancellation) => ({
            ...row,
            cancellation,
            partialCredits: partialCreditsByInvoice.get(id) ?? [],
          }))
        );
      }
    );
  });

  /**
   * One of the customer's invoices. Another customer's invoice, an unknown id,
   * and text that is no invoice id all read as `null`; the last one without a
   * query.
   */
  const findForCustomer = Effect.fn("InvoiceRepository.findForCustomer")(
    (dotyposCustomerId: DotyposCustomerId, invoiceId: string) =>
      Option.match(decodeInvoiceId(invoiceId), {
        onNone: () => Effect.succeed(null),
        onSome: (id) => loadCustomerInvoice(dotyposCustomerId, id),
      })
  );

  return {
    findById,
    findForCustomer,
    findInvoicedPasses,
    findLatestByPaymentAttemptId,
    findLatestByReservationId,
    findLiveByPaymentAttemptId,
    findLiveByReservationId,
    findManualIssuerProfileLinks,
    findIds,
    list,
    listBoundedForCustomer,
    listForCustomer,
    listMetadataForCustomer,
    listWithUnreadable,
  };
});

const decodeInvoiceId = Schema.decodeUnknownOption(invoiceIdSchema);

/** A later invoice of the same chain that replaces the read one. */
const successor = alias(invoices, "successor");

/** No cancellation is recorded for the invoice. */
const isUncancelled = sql`not exists (select 1 from ${invoiceCancellations} where ${invoiceCancellations.invoiceId} = ${invoices.id})`;

const chainSuccessor = sql.identifier("chain_successor");
const successorColumn = (column: { readonly name: string }) =>
  sql`${chainSuccessor}.${sql.identifier(column.name)}`;

/**
 * No later invoice replaces the invoice: it is its chain's tail. The chain's
 * links, not issue times, decide its order.
 */
export const isChainTail = sql`not exists (select 1 from ${invoices} ${chainSuccessor} where ${successorColumn(invoices.replacesInvoiceId)} = ${invoices.id})`;

/** No later invoice of the same payment attempt replaces the invoice. */
const isAttemptChainTail = sql`not exists (select 1 from ${invoices} ${chainSuccessor} where ${successorColumn(invoices.replacesInvoiceId)} = ${invoices.id} and ${successorColumn(invoices.paymentAttemptId)} = ${invoices.paymentAttemptId})`;

/**
 * A cancellation and its corrective document are recorded together, so a
 * cancelled invoice without its document number is corrupt.
 */
const toCancellationFact = Effect.fn("InvoiceRepository.toCancellationFact")(
  function* (
    row: {
      readonly cancelledAt: Temporal.Instant | null;
      readonly cancellationCause: InvoiceCancellationCause | null;
      readonly cancellationWithdrawalId: string | null;
      readonly correctiveDocumentNumber: CorrectiveDocumentNumber | null;
    },
    reference: AccountingRecordReference
  ) {
    if (row.cancelledAt === null) return null;
    if (
      row.cancellationCause === null ||
      row.correctiveDocumentNumber === null
    ) {
      return yield* new AccountingRecordUnavailable({
        operation: "validate",
        reference,
        message: "Invoice cancellation has no corrective document.",
      });
    }
    return {
      cancelledAt: row.cancelledAt,
      cause:
        row.cancellationWithdrawalId !== null
          ? "customer_withdrawal"
          : row.cancellationCause,
      correctiveDocumentNumber: row.correctiveDocumentNumber,
    } satisfies InvoiceCancellationFact;
  }
);

/** The invoice when it is a reservation invoice, else `null`. */
export const asReservationInvoice = (invoice: Invoice | null) =>
  invoice &&
  invoice.workspaceReservationId !== null &&
  invoice.paymentAttemptId !== null &&
  !isLineItemInvoiceDocument(invoice.document)
    ? ({
        ...invoice,
        workspaceReservationId: invoice.workspaceReservationId,
        paymentAttemptId: invoice.paymentAttemptId,
        document: invoice.document,
      } satisfies ReservationInvoice)
    : null;

interface StoredInvoiceRow {
  readonly id: string;
  readonly workspaceReservationId: string | null;
  readonly paymentAttemptId: PaymentAttemptId | null;
  readonly dotyposCustomerId: string;
  readonly invoiceNumber: string;
  readonly issuedAt: Temporal.Instant;
}

interface StoredInvoice {
  readonly row: StoredInvoiceRow;
  readonly document: InvoiceDocument;
}

const matchesInvoiceIdentity = ({ document, row }: StoredInvoice) =>
  document.dotyposCustomerId === row.dotyposCustomerId &&
  document.invoiceNumber === row.invoiceNumber &&
  Temporal.Instant.compare(
    Temporal.Instant.from(document.issuedAt),
    row.issuedAt
  ) === 0;

const matchesInvoiceSource = ({ document, row }: StoredInvoice) => {
  if (isManualInvoiceDocument(document)) {
    return (
      document.invoiceId === row.id &&
      row.workspaceReservationId === null &&
      row.paymentAttemptId === null
    );
  }
  const reservationId = isEntryPackInvoiceDocument(document)
    ? null
    : document.workspaceReservationId;
  return (
    reservationId === row.workspaceReservationId &&
    document.paymentAttemptId === row.paymentAttemptId
  );
};

const storedInvoiceReference = (
  row: StoredInvoiceRow
): AccountingRecordReference =>
  row.paymentAttemptId === null
    ? { type: "invoiceId", id: invoiceIdSchema.make(row.id) }
    : { type: "paymentAttemptId", id: row.paymentAttemptId };

const validateStoredInvoice = Effect.fn(
  "InvoiceRepository.validateStoredInvoice"
)(function* (input: StoredInvoice) {
  if (!matchesInvoiceIdentity(input) || !matchesInvoiceSource(input)) {
    return yield* new AccountingRecordUnavailable({
      operation: "validate",
      reference: storedInvoiceReference(input.row),
      message: "Invoice metadata does not match its encrypted document.",
    });
  }
});
