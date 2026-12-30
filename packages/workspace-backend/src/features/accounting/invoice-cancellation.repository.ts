import {
  type CorrectiveDocumentId,
  correctiveDocumentIdSchema,
  formatCorrectiveDocumentNumber,
} from "@deskohub/workspace-domain/features/accounting/corrective-document";
import {
  type InvoiceCancellationCause,
  InvoiceCancellationError,
  type InvoiceCancellationRecord,
  type InvoiceCorrectionActor,
  type InvoiceNoticeStatus,
  type InvoiceNoticeSummary,
  type InvoicePartialCreditCause,
  type InvoicePartialCreditRecord,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { InvoiceEmailDeliveryAudience } from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  invoiceIssuedPlainDate,
  type RecordedPaymentRefund,
  remainingInvoiceAmount,
  resolveAlreadyRefundedAt,
  resolveWithdrawalCreditNoteScope,
  sumDecimalAmounts,
  validatePartialCreditAmount,
  validateStaffCorrectiveEventDate,
} from "@deskohub/workspace-domain/features/accounting/partial-refund-credit-note-policy";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { WithdrawalId } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentPlainDate,
  type PlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { censorLogValue } from "@deskohub/workspace-telemetry/censorship";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { BigDecimal, Context, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../db/database.service";
import {
  correctiveDocumentNumberCounters,
  correctiveDocuments,
  customerWithdrawalCompatibilityActor,
  invoiceCancellationNoticeDeliveries,
  invoiceCancellations,
  invoiceEmailDeliveries,
  invoiceEmailDeliveryAudiences,
  invoicePartialCreditNoticeDeliveries,
  invoicePartialCredits,
  invoices,
  paymentAttempts,
  type StoredInvoiceCancellationCause,
} from "../../db/schema";
import type { DatabaseQueryError } from "../../db/sql-constraint";
import { CorrectiveDocuments } from "./accounting-document-factories";
import {
  hydrateFullCancellationDocument,
  hydratePartialCreditDocument,
  sealedCorrectiveDocuments,
  sealedPartialCreditDocuments,
} from "./corrective-document-reads";
import {
  type CorrectiveDocument,
  decodeCorrectiveDocument,
  decodeLegacyCorrectiveDocument,
  decodeStoredPartialCreditDocument,
  toLegacyCorrectiveDocument,
  toStoredPartialCreditDocument,
} from "./corrective-document-schema";
import { allocateAnnualNumber } from "./document-numbering";
import {
  type AcceptedInvoiceDelivery,
  type AcceptedPartialCreditDelivery,
  type FailedInvoiceDelivery,
  type FailedPartialCreditDelivery,
  type InvoiceDeliveryClaim,
  makeInvoiceDeliveryLedger,
  makePartialCreditNoticeLedger,
} from "./invoice-delivery-ledger";
import { makeInvoiceReads } from "./invoice-reads";
import type { Invoice } from "./invoice-record";
import { getInvoiceSettlement, getInvoiceTotal } from "./invoice-settlement";

/** A corrective notice this worker may send: its audience and attempt. */
export interface InvoiceNoticeClaim extends InvoiceDeliveryClaim {
  readonly audience: InvoiceEmailDeliveryAudience;
}

export interface InvoiceCancellationRecording {
  /** False when the invoice was already cancelled; nothing was recorded. */
  readonly changed: boolean;
  readonly record: InvoiceCancellationRecord;
  /** The notices this recording claimed for sending; empty when unchanged. */
  readonly claims: readonly InvoiceNoticeClaim[];
}

export interface InvoicePartialCreditRecording {
  /** False when the same withdrawal or request already issued this credit note. */
  readonly changed: boolean;
  readonly record: InvoicePartialCreditRecord;
  /** The notices this recording claimed for sending; empty when unchanged. */
  readonly claims: readonly InvoiceNoticeClaim[];
}

export type WithdrawalInvoiceRepositoryRecording =
  | ({
      readonly kind: "full_cancellation";
      readonly invoiceNumber: Invoice["invoiceNumber"];
    } & InvoiceCancellationRecording)
  | ({
      readonly kind: "partial_credit";
      readonly invoiceNumber: Invoice["invoiceNumber"];
    } & InvoicePartialCreditRecording);

export interface IInvoiceCancellationRepository {
  /**
   * Cancels the invoice once, inside the caller's transaction: locks the
   * invoice row, issues the corrective document under the next `WS-OD`
   * number (reversing only the remaining uncredited balance if partial credit
   * notes already exist), and claims the notices owed. Cancelling a cancelled
   * invoice records nothing and returns the existing cancellation.
   */
  readonly record: (input: {
    readonly invoiceId: InvoiceId;
    readonly cause: InvoiceCancellationCause;
    readonly actor: InvoiceCorrectionActor;
    readonly confirmedCustomerNotice: boolean;
    readonly eventAt?: Temporal.Instant;
    /** Optional staff-provided Prague calendar date validated against [invoiceIssuedOn, today]. */
    readonly eventDate?: PlainDate;
  }) => Effect.Effect<
    InvoiceCancellationRecording,
    InvoiceCancellationError | DatabaseQueryError,
    WorkspaceTransaction
  >;
  /**
   * Records one partial credit note against a live invoice inside the caller's
   * transaction. Idempotent on `(invoiceId, withdrawalId)` for customer
   * withdrawals and `(invoiceId, requestId)` for staff requests.
   */
  readonly recordPartialCredit: (input: {
    readonly invoiceId: InvoiceId;
    readonly creditedAmount: string;
    readonly cause: InvoicePartialCreditCause;
    readonly actor: InvoiceCorrectionActor;
    readonly confirmedCustomerNotice: boolean;
    readonly eventAt?: Temporal.Instant;
    /** Optional staff-provided Prague calendar date validated against [invoiceIssuedOn, today]. */
    readonly eventDate?: PlainDate;
    readonly requestId?: string;
  }) => Effect.Effect<
    InvoicePartialCreditRecording,
    InvoiceCancellationError | DatabaseQueryError,
    WorkspaceTransaction
  >;
  /**
   * Atomically locks the invoice row (`FOR NO KEY UPDATE`), checks existing
   * withdrawal credits / cancellation, computes the credit-note scope from the
   * locked invoice and prior partial credits, and records either a full
   * cancellation, a partial credit note, an idempotent replay, or `null` when
   * no document is owed. Runs inside the caller's transaction after any
   * reservation or order lock so canonical lock ordering is preserved.
   */
  readonly recordForWithdrawal: (input: {
    readonly invoiceId: InvoiceId;
    readonly withdrawalId: WithdrawalId;
    readonly actor: Extract<
      InvoiceCorrectionActor,
      { readonly source: "customer-withdrawal" }
    >;
    readonly refundAmount: Pick<Money, "value" | "exponent">;
    readonly isFullWithdrawal: boolean;
    readonly submittedAt: Temporal.Instant;
  }) => Effect.Effect<
    WithdrawalInvoiceRepositoryRecording | null,
    InvoiceCancellationError | DatabaseQueryError,
    WorkspaceTransaction
  >;
  readonly find: (
    invoiceId: InvoiceId
  ) => Effect.Effect<InvoiceCancellationRecord | null, EffectDrizzleQueryError>;
  /** The cancellations among the requested invoices; live ones are absent. */
  readonly findMany: (
    invoiceIds: readonly InvoiceId[]
  ) => Effect.Effect<
    ReadonlyMap<InvoiceId, InvoiceCancellationRecord>,
    EffectDrizzleQueryError
  >;
  readonly findPartialCredit: (
    partialCreditId: CorrectiveDocumentId
  ) => Effect.Effect<
    InvoicePartialCreditRecord | null,
    EffectDrizzleQueryError
  >;
  readonly findPartialCreditsForInvoices: (
    invoiceIds: readonly InvoiceId[]
  ) => Effect.Effect<
    ReadonlyMap<InvoiceId, readonly InvoicePartialCreditRecord[]>,
    EffectDrizzleQueryError
  >;
  readonly findPartialCreditByWithdrawal: (input: {
    readonly invoiceId: InvoiceId;
    readonly withdrawalId: WithdrawalId;
  }) => Effect.Effect<
    InvoicePartialCreditRecord | null,
    EffectDrizzleQueryError
  >;
  readonly listPartialCreditIdsForInvoice: (
    invoiceId: InvoiceId
  ) => Effect.Effect<readonly CorrectiveDocumentId[], EffectDrizzleQueryError>;
  /**
   * Decrypts the full-cancellation corrective document; `null` for a live
   * invoice.
   */
  readonly loadCorrectiveDocument: (
    invoiceId: InvoiceId
  ) => Effect.Effect<
    CorrectiveDocument | null,
    InvoiceCancellationError | EffectDrizzleQueryError
  >;
  /**
   * Decrypts one partial credit note document; `null` when absent.
   */
  readonly loadPartialCreditDocument: (
    partialCreditId: CorrectiveDocumentId
  ) => Effect.Effect<
    CorrectiveDocument | null,
    InvoiceCancellationError | EffectDrizzleQueryError
  >;
  readonly claimNotice: (input: {
    readonly invoiceId: InvoiceId;
    readonly audience: InvoiceEmailDeliveryAudience;
  }) => Effect.Effect<InvoiceNoticeClaim | null, DatabaseQueryError>;
  readonly claimPartialCreditNotice: (input: {
    readonly partialCreditId: CorrectiveDocumentId;
    readonly audience: InvoiceEmailDeliveryAudience;
  }) => Effect.Effect<InvoiceNoticeClaim | null, DatabaseQueryError>;
  readonly markNoticeAccepted: (
    accepted: AcceptedInvoiceDelivery
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly markNoticeFailed: (
    failed: FailedInvoiceDelivery
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly markPartialCreditNoticeAccepted: (
    accepted: AcceptedPartialCreditDelivery
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly markPartialCreditNoticeFailed: (
    failed: FailedPartialCreditDelivery
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
}

export class InvoiceCancellationRepository extends Context.Service<
  InvoiceCancellationRepository,
  IInvoiceCancellationRepository
>()("@deskohub-workspace/accounting/InvoiceCancellationRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const sealedDocuments = yield* sealedCorrectiveDocuments;
      const sealedPartialDocuments = yield* sealedPartialCreditDocuments;
      const reads = yield* makeInvoiceReads;
      const correctiveDocumentFactory = yield* CorrectiveDocuments;
      const noticeLedger = makeInvoiceDeliveryLedger(
        db,
        invoiceCancellationNoticeDeliveries
      );
      const partialNoticeLedger = makePartialCreditNoticeLedger(
        db,
        invoicePartialCreditNoticeDeliveries
      );

      const loadCustomerNoticeOwedInvoiceIds = (
        invoiceIds: readonly InvoiceId[]
      ) =>
        invoiceIds.length === 0
          ? Effect.succeed(new Set<InvoiceId>())
          : db
              .select({ invoiceId: invoiceEmailDeliveries.invoiceId })
              .from(invoiceEmailDeliveries)
              .where(
                and(
                  inArray(invoiceEmailDeliveries.invoiceId, invoiceIds),
                  eq(invoiceEmailDeliveries.audience, "customer"),
                  isNotNull(invoiceEmailDeliveries.acceptedAt)
                )
              )
              .pipe(
                Effect.map(
                  (rows) => new Set(rows.map(({ invoiceId }) => invoiceId))
                )
              );

      const findMany = Effect.fn("InvoiceCancellationRepository.findMany")(
        function* (invoiceIds: readonly InvoiceId[]) {
          const rows =
            invoiceIds.length === 0
              ? []
              : yield* db
                  .select({
                    invoiceId: invoiceCancellations.invoiceId,
                    cancelledAt: invoiceCancellations.cancelledAt,
                    cause: invoiceCancellations.cause,
                    source: invoiceCancellations.source,
                    actorAccountId: invoiceCancellations.actorAccountId,
                    actorAccountEmail: invoiceCancellations.actorAccountEmail,
                    withdrawalId: invoiceCancellations.withdrawalId,
                    correctiveDocumentNumber:
                      correctiveDocuments.documentNumber,
                    correctiveDocumentIssuedAt: correctiveDocuments.issuedAt,
                  })
                  .from(invoiceCancellations)
                  .innerJoin(
                    correctiveDocuments,
                    eq(
                      correctiveDocuments.cancelledInvoiceId,
                      invoiceCancellations.invoiceId
                    )
                  )
                  .where(inArray(invoiceCancellations.invoiceId, invoiceIds));
          const foundIds = rows.map(({ invoiceId }) => invoiceId);
          const notices =
            foundIds.length === 0
              ? []
              : yield* db
                  .select({
                    invoiceId: invoiceCancellationNoticeDeliveries.invoiceId,
                    audience: invoiceCancellationNoticeDeliveries.audience,
                    state: invoiceCancellationNoticeDeliveries.state,
                    stale: sql<boolean>`${noticeLedger.isStaleClaim()}`,
                  })
                  .from(invoiceCancellationNoticeDeliveries)
                  .where(
                    inArray(
                      invoiceCancellationNoticeDeliveries.invoiceId,
                      foundIds
                    )
                  );
          const customerNoticeOwed =
            yield* loadCustomerNoticeOwedInvoiceIds(foundIds);
          const noticesByInvoice = Map.groupBy(
            notices,
            ({ invoiceId }) => invoiceId
          );
          return new Map(
            rows.map((row): [InvoiceId, InvoiceCancellationRecord] => {
              const customerWithdrawal = row.withdrawalId !== null;
              return [
                row.invoiceId,
                {
                  invoiceId: row.invoiceId,
                  cancelledAt: row.cancelledAt,
                  cause: customerWithdrawal ? "customer_withdrawal" : row.cause,
                  correctiveDocumentNumber: row.correctiveDocumentNumber,
                  correctiveDocumentIssuedAt: row.correctiveDocumentIssuedAt,
                  source: customerWithdrawal
                    ? "customer-withdrawal"
                    : row.source,
                  actor: customerWithdrawal
                    ? { accountId: null, email: null }
                    : {
                        accountId: row.actorAccountId,
                        email: row.actorAccountEmail,
                      },
                  withdrawalId: row.withdrawalId,
                  notices: summarizeNotices(
                    noticesByInvoice.get(row.invoiceId) ?? [],
                    customerNoticeOwed.has(row.invoiceId)
                  ),
                },
              ];
            })
          );
        }
      );

      const find = Effect.fn("InvoiceCancellationRepository.find")(function* (
        invoiceId: InvoiceId
      ) {
        return (yield* findMany([invoiceId])).get(invoiceId) ?? null;
      });

      const hydratePartialCredits = Effect.fnUntraced(function* (
        rows: readonly {
          readonly id: CorrectiveDocumentId;
          readonly invoiceId: InvoiceId;
          readonly documentNumber: InvoicePartialCreditRecord["documentNumber"];
          readonly issuedAt: Temporal.Instant;
          readonly creditedAmount: string;
          readonly currency: string;
          readonly cause: InvoicePartialCreditCause;
          readonly source: InvoicePartialCreditRecord["source"];
          readonly actorAccountId: InvoicePartialCreditRecord["actor"]["accountId"];
          readonly actorAccountEmail: string | null;
          readonly withdrawalId: WithdrawalId | null;
        }[]
      ) {
        if (rows.length === 0) {
          const empty: readonly InvoicePartialCreditRecord[] = [];
          return empty;
        }
        const creditIds = rows.map(({ id }) => id);
        const invoiceIds = [...new Set(rows.map(({ invoiceId }) => invoiceId))];
        const notices = yield* db
          .select({
            partialCreditId:
              invoicePartialCreditNoticeDeliveries.partialCreditId,
            audience: invoicePartialCreditNoticeDeliveries.audience,
            state: invoicePartialCreditNoticeDeliveries.state,
            stale: sql<boolean>`${partialNoticeLedger.isStaleClaim()}`,
          })
          .from(invoicePartialCreditNoticeDeliveries)
          .where(
            inArray(
              invoicePartialCreditNoticeDeliveries.partialCreditId,
              creditIds
            )
          );
        const customerNoticeOwed =
          yield* loadCustomerNoticeOwedInvoiceIds(invoiceIds);
        const noticesByCredit = Map.groupBy(
          notices,
          ({ partialCreditId }) => partialCreditId
        );
        return rows.map(
          (row): InvoicePartialCreditRecord => ({
            id: row.id,
            invoiceId: row.invoiceId,
            documentNumber: row.documentNumber,
            issuedAt: row.issuedAt,
            creditedAmount: row.creditedAmount,
            currency: row.currency,
            cause: row.cause,
            source: row.source,
            actor: {
              accountId: row.actorAccountId,
              email: row.actorAccountEmail,
            },
            withdrawalId: row.withdrawalId,
            notices: summarizeNotices(
              noticesByCredit.get(row.id) ?? [],
              customerNoticeOwed.has(row.invoiceId)
            ),
          })
        );
      });

      const selectPartialCreditColumns = {
        id: invoicePartialCredits.id,
        invoiceId: invoicePartialCredits.invoiceId,
        documentNumber: invoicePartialCredits.documentNumber,
        issuedAt: invoicePartialCredits.issuedAt,
        creditedAmount: invoicePartialCredits.creditedAmount,
        currency: invoicePartialCredits.currency,
        cause: invoicePartialCredits.cause,
        source: invoicePartialCredits.source,
        actorAccountId: invoicePartialCredits.actorAccountId,
        actorAccountEmail: invoicePartialCredits.actorAccountEmail,
        withdrawalId: invoicePartialCredits.withdrawalId,
      };

      const findPartialCredit = Effect.fn(
        "InvoiceCancellationRepository.findPartialCredit"
      )(function* (partialCreditId: CorrectiveDocumentId) {
        const rows = yield* db
          .select(selectPartialCreditColumns)
          .from(invoicePartialCredits)
          .where(eq(invoicePartialCredits.id, partialCreditId))
          .limit(1);
        return (yield* hydratePartialCredits(rows))[0] ?? null;
      });

      const findPartialCreditsForInvoices = Effect.fn(
        "InvoiceCancellationRepository.findPartialCreditsForInvoices"
      )(function* (invoiceIds: readonly InvoiceId[]) {
        if (invoiceIds.length === 0) {
          return new Map<InvoiceId, readonly InvoicePartialCreditRecord[]>();
        }
        const rows = yield* db
          .select(selectPartialCreditColumns)
          .from(invoicePartialCredits)
          .where(inArray(invoicePartialCredits.invoiceId, invoiceIds))
          .orderBy(
            asc(invoicePartialCredits.issuedAt),
            asc(invoicePartialCredits.documentNumber)
          );
        const hydrated = yield* hydratePartialCredits(rows);
        const grouped = new Map<
          InvoiceId,
          readonly InvoicePartialCreditRecord[]
        >();
        for (const record of hydrated) {
          const list = grouped.get(record.invoiceId);
          grouped.set(record.invoiceId, list ? [...list, record] : [record]);
        }
        return grouped;
      });

      const findPartialCreditByWithdrawal = Effect.fn(
        "InvoiceCancellationRepository.findPartialCreditByWithdrawal"
      )(function* (input: {
        readonly invoiceId: InvoiceId;
        readonly withdrawalId: WithdrawalId;
      }) {
        const rows = yield* db
          .select(selectPartialCreditColumns)
          .from(invoicePartialCredits)
          .where(
            and(
              eq(invoicePartialCredits.invoiceId, input.invoiceId),
              eq(invoicePartialCredits.withdrawalId, input.withdrawalId)
            )
          )
          .limit(1);
        return (yield* hydratePartialCredits(rows))[0] ?? null;
      });

      const listPartialCreditIdsForInvoice = Effect.fn(
        "InvoiceCancellationRepository.listPartialCreditIdsForInvoice"
      )(function* (invoiceId: InvoiceId) {
        const rows = yield* db
          .select({ id: invoicePartialCredits.id })
          .from(invoicePartialCredits)
          .where(eq(invoicePartialCredits.invoiceId, invoiceId))
          .orderBy(
            asc(invoicePartialCredits.issuedAt),
            asc(invoicePartialCredits.documentNumber)
          );
        return rows.map(({ id }) => id);
      });

      const cancellationError = (
        invoiceId: InvoiceId,
        code: InvoiceCancellationError["code"],
        message: string,
        cause?: unknown
      ) =>
        new InvoiceCancellationError({
          code,
          invoiceId,
          message,
          cause: cause === undefined ? undefined : censorLogValue(cause),
        });

      const checkCustomerNoticeConfirmation = Effect.fnUntraced(function* (
        txDb: WorkspaceTransaction["Service"]["db"],
        invoiceId: InvoiceId,
        confirmedCustomerNotice: boolean
      ) {
        const [customerDelivery] = yield* txDb
          .select({
            state: invoiceEmailDeliveries.state,
            acceptedAt: invoiceEmailDeliveries.acceptedAt,
          })
          .from(invoiceEmailDeliveries)
          .where(
            and(
              eq(invoiceEmailDeliveries.invoiceId, invoiceId),
              eq(invoiceEmailDeliveries.audience, "customer")
            )
          )
          .limit(1);
        const sentToCustomer = customerDelivery?.acceptedAt != null;
        const customerEmailInFlight = customerDelivery?.state === "processing";
        if (
          (sentToCustomer || customerEmailInFlight) &&
          !confirmedCustomerNotice
        ) {
          return yield* cancellationError(
            invoiceId,
            "confirmation_stale",
            "The invoice was sent to the customer since the confirmation was checked."
          );
        }
        return sentToCustomer;
      });

      const readRecordedPaymentRefund = Effect.fnUntraced(function* (
        txDb: WorkspaceTransaction["Service"]["db"],
        paymentAttemptId: Invoice["paymentAttemptId"]
      ) {
        if (!paymentAttemptId) return null;
        const [attempt] = yield* txDb
          .select({
            state: paymentAttempts.state,
            refundState: paymentAttempts.refundState,
            refundedAmountValue: paymentAttempts.refundedAmountValue,
            refundedAt: paymentAttempts.refundedAt,
            soleRefundAmountValue: paymentAttempts.soleRefundAmountValue,
            soleRefundedAt: paymentAttempts.soleRefundedAt,
            amountExponent: paymentAttempts.amountExponent,
            currency: paymentAttempts.currency,
          })
          .from(paymentAttempts)
          .where(
            eq(
              paymentAttempts.id,
              paymentAttemptIdSchema.make(paymentAttemptId)
            )
          )
          .limit(1);
        if (
          attempt?.state !== "paid" ||
          attempt.refundedAmountValue === null ||
          attempt.refundedAmountValue <= 0 ||
          attempt.refundedAt === null
        ) {
          return null;
        }
        return {
          refundState: attempt.refundState,
          amount: {
            value: attempt.refundedAmountValue,
            exponent: attempt.amountExponent,
          },
          currency: attempt.currency,
          refundedAt: attempt.refundedAt,
          soleRefund:
            attempt.soleRefundAmountValue !== null &&
            attempt.soleRefundedAt !== null
              ? {
                  amountValue: attempt.soleRefundAmountValue,
                  refundedAt: attempt.soleRefundedAt,
                }
              : null,
        } satisfies RecordedPaymentRefund;
      });

      const hasCorrectiveDocumentForPaymentAttempt = Effect.fnUntraced(
        function* (
          txDb: WorkspaceTransaction["Service"]["db"],
          paymentAttemptId: Invoice["paymentAttemptId"]
        ) {
          if (!paymentAttemptId) return false;
          const attemptId = paymentAttemptIdSchema.make(paymentAttemptId);
          const [existingFull] = yield* txDb
            .select({ id: correctiveDocuments.cancelledInvoiceId })
            .from(correctiveDocuments)
            .innerJoin(
              invoices,
              eq(invoices.id, correctiveDocuments.cancelledInvoiceId)
            )
            .where(eq(invoices.paymentAttemptId, attemptId))
            .limit(1);
          if (existingFull) return true;
          const [existingPartial] = yield* txDb
            .select({ id: invoicePartialCredits.id })
            .from(invoicePartialCredits)
            .innerJoin(
              invoices,
              eq(invoices.id, invoicePartialCredits.invoiceId)
            )
            .where(eq(invoices.paymentAttemptId, attemptId))
            .limit(1);
          return existingPartial !== undefined;
        }
      );

      const resolveEventAt = Effect.fnUntraced(function* (input: {
        readonly invoiceId: InvoiceId;
        readonly invoiceIssuedAt: Temporal.Instant;
        readonly eventAt?: Temporal.Instant;
        readonly eventDate?: PlainDate;
      }) {
        if (input.eventDate === undefined) {
          return input.eventAt;
        }
        const timeZone = workspaceSiteConstants.location.timeZone;
        const today = yield* currentPlainDate(timeZone);
        const validated = validateStaffCorrectiveEventDate({
          eventDate: input.eventDate,
          invoiceIssuedOn: invoiceIssuedPlainDate(
            input.invoiceIssuedAt,
            timeZone
          ),
          today,
          timeZone,
        });
        if (!validated.ok) {
          return yield* cancellationError(
            input.invoiceId,
            validated.reason,
            validated.reason === "event_date_in_future"
              ? "The accounting event date cannot be in the future."
              : "The accounting event date cannot be before the corrected invoice's issue date."
          );
        }
        return validated.eventAt;
      });

      const record = Effect.fn("InvoiceCancellationRepository.record")(
        function* (
          input: Parameters<IInvoiceCancellationRepository["record"]>[0]
        ) {
          const { db: txDb } = yield* WorkspaceTransaction;
          const { invoiceId } = input;

          // A row lock fires no update trigger. NO KEY UPDATE serializes
          // cancellations and partial credits without blocking delivery FKs.
          const [locked] = yield* txDb
            .select({ id: invoices.id })
            .from(invoices)
            .where(eq(invoices.id, invoiceId))
            .limit(1)
            .for("no key update");
          if (!locked) {
            return yield* cancellationError(
              invoiceId,
              "not_found",
              "The invoice does not exist."
            );
          }

          const existing = yield* find(invoiceId);
          if (existing) {
            return {
              changed: false,
              record: existing,
              claims: [],
            } satisfies InvoiceCancellationRecording;
          }

          const invoice = yield* reads
            .findById(invoiceId)
            .pipe(
              Effect.catchTag("AccountingRecordUnavailable", (cause) =>
                Effect.fail(
                  cancellationError(
                    invoiceId,
                    "document_unavailable",
                    "The invoice document could not be read.",
                    cause
                  )
                )
              )
            );
          if (!invoice) {
            return yield* cancellationError(
              invoiceId,
              "document_unavailable",
              "The invoice disappeared while cancelling."
            );
          }

          const resolvedEventAt = yield* resolveEventAt({
            invoiceId,
            invoiceIssuedAt: invoice.issuedAt,
            eventAt: input.eventAt,
            eventDate: input.eventDate,
          });

          const sentToCustomer = yield* checkCustomerNoticeConfirmation(
            txDb,
            invoiceId,
            input.confirmedCustomerNotice
          );

          const priorPartialCredits = yield* txDb
            .select({
              documentNumber: invoicePartialCredits.documentNumber,
              creditedAmount: invoicePartialCredits.creditedAmount,
            })
            .from(invoicePartialCredits)
            .where(eq(invoicePartialCredits.invoiceId, invoiceId))
            .orderBy(
              asc(invoicePartialCredits.issuedAt),
              asc(invoicePartialCredits.documentNumber)
            );

          const total = getInvoiceTotal(invoice.document);
          const alreadyCredited = sumDecimalAmounts(
            priorPartialCredits.map((credit) => credit.creditedAmount)
          );
          const creditedAmount =
            priorPartialCredits.length > 0
              ? remainingInvoiceAmount({
                  invoiceTotal: total.amount,
                  alreadyCredited,
                })
              : total.amount;
          const paid =
            getInvoiceSettlement(invoice.document, invoice.recordedPayment)
              ._tag === "Paid";
          const settlement =
            paid &&
            BigDecimal.isPositive(BigDecimal.fromStringUnsafe(creditedAmount))
              ? "refund_due"
              : "nothing_due";
          const recordedRefund = yield* readRecordedPaymentRefund(
            txDb,
            invoice.paymentAttemptId
          );
          const hasOtherCorrectiveDocumentForPaymentAttempt =
            yield* hasCorrectiveDocumentForPaymentAttempt(
              txDb,
              invoice.paymentAttemptId
            );
          const refundedAt = resolveAlreadyRefundedAt({
            cause: input.cause,
            settlement,
            currency: total.currency,
            creditedAmount,
            recordedRefund,
            hasOtherCorrectiveDocumentForPaymentAttempt,
            withdrawalSubmittedAt:
              input.cause === "customer_withdrawal"
                ? resolvedEventAt
                : undefined,
          });

          const reference = { type: "invoiceId", id: invoiceId } as const;
          const sealer = yield* sealedDocuments
            .sealer(reference)
            .pipe(
              Effect.mapError((cause) =>
                cancellationError(
                  invoiceId,
                  "persistence_failed",
                  "The corrective document encryption key is unavailable.",
                  cause
                )
              )
            );
          const allocated = yield* allocateAnnualNumber(
            correctiveDocumentNumberCounters
          ).pipe(
            Effect.catchTag("DocumentNumberAllocationError", ({ message }) =>
              Effect.fail(
                cancellationError(invoiceId, "persistence_failed", message)
              )
            )
          );
          const documentNumber = formatCorrectiveDocumentNumber({
            year: allocated.numberingYear,
            sequence: allocated.numberingSequence,
          });
          const document = yield* decodeCorrectiveDocument(
            correctiveDocumentFactory.make({
              invoice,
              cause: input.cause,
              actor: input.actor,
              documentNumber,
              issuedAt: allocated.issuedAt,
              eventAt: resolvedEventAt,
              refundedAt: refundedAt ?? undefined,
              priorPartialCredits,
            })
          ).pipe(
            Effect.mapError(() =>
              cancellationError(
                invoiceId,
                "document_unavailable",
                "The corrective document schema is invalid."
              )
            )
          );

          const legacyDocument = yield* decodeLegacyCorrectiveDocument(
            toLegacyCorrectiveDocument(document)
          ).pipe(
            Effect.mapError(() =>
              cancellationError(
                invoiceId,
                "document_unavailable",
                "The corrective document compatibility payload is invalid."
              )
            )
          );

          const cancellationActorColumns = toCancellationActorColumns(
            input.actor
          );
          const storedCause: StoredInvoiceCancellationCause =
            input.actor.source !== "customer-withdrawal" &&
            input.cause === "reservation_cancellation"
              ? "reservation_cancellation"
              : "invoice_cancellation";
          const priorCorrectiveDocumentNumbers =
            priorPartialCredits.length > 0
              ? priorPartialCredits.map((credit) => credit.documentNumber)
              : null;
          yield* txDb.insert(invoiceCancellations).values({
            invoiceId,
            cancelledAt: allocated.issuedAt,
            cause: storedCause,
            ...cancellationActorColumns,
          });
          yield* sealer
            .seal({
              reference,
              value: legacyDocument,
              insert: (sealed) =>
                txDb.insert(correctiveDocuments).values({
                  cancelledInvoiceId: invoiceId,
                  documentNumber,
                  numberingYear: allocated.numberingYear,
                  numberingSequence: allocated.numberingSequence,
                  keyId: sealed.keyId,
                  encryptedDocument: sealed.ciphertext,
                  issuedAt: allocated.issuedAt,
                  eventAt: resolvedEventAt ?? null,
                  refundedAt: refundedAt ?? null,
                  priorCorrectiveDocumentNumbers,
                }),
            })
            .pipe(
              Effect.mapError((cause) =>
                cancellationError(
                  invoiceId,
                  "persistence_failed",
                  "The corrective document could not be encrypted.",
                  cause
                )
              )
            );

          const owedAudiences = invoiceEmailDeliveryAudiences.filter(
            (audience) => audience === "internal" || sentToCustomer
          );
          const claims = yield* noticeLedger.claimNew({
            invoiceId,
            audiences: owedAudiences,
            claimedAt: allocated.issuedAt,
          });

          const recorded = yield* find(invoiceId);
          if (!recorded) {
            return yield* Effect.die(
              new Error(
                "An invoice cancellation disappeared after it was recorded."
              )
            );
          }
          return {
            changed: true,
            record: recorded,
            claims,
          } satisfies InvoiceCancellationRecording;
        }
      );

      const recordPartialCredit = Effect.fn(
        "InvoiceCancellationRepository.recordPartialCredit"
      )(function* (
        input: Parameters<
          IInvoiceCancellationRepository["recordPartialCredit"]
        >[0]
      ) {
        const { db: txDb } = yield* WorkspaceTransaction;
        const { invoiceId } = input;

        const [locked] = yield* txDb
          .select({ id: invoices.id })
          .from(invoices)
          .where(eq(invoices.id, invoiceId))
          .limit(1)
          .for("no key update");
        if (!locked) {
          return yield* cancellationError(
            invoiceId,
            "not_found",
            "The invoice does not exist."
          );
        }

        // Idempotent replay by withdrawalId or staff requestId.
        if (input.actor.source === "customer-withdrawal") {
          const existing = yield* findPartialCreditByWithdrawal({
            invoiceId,
            withdrawalId: input.actor.withdrawalId,
          });
          if (existing) {
            return {
              changed: false,
              record: existing,
              claims: [],
            } satisfies InvoicePartialCreditRecording;
          }
        } else if (input.requestId) {
          const rows = yield* txDb
            .select(selectPartialCreditColumns)
            .from(invoicePartialCredits)
            .where(
              and(
                eq(invoicePartialCredits.invoiceId, invoiceId),
                eq(invoicePartialCredits.requestId, input.requestId)
              )
            )
            .limit(1);
          const existing = (yield* hydratePartialCredits(rows))[0];
          if (existing) {
            return {
              changed: false,
              record: existing,
              claims: [],
            } satisfies InvoicePartialCreditRecording;
          }
        }

        const existingCancellation = yield* find(invoiceId);
        if (existingCancellation) {
          return yield* cancellationError(
            invoiceId,
            "already_cancelled",
            "A cancelled invoice cannot be partially credited."
          );
        }

        const invoice = yield* reads
          .findById(invoiceId)
          .pipe(
            Effect.catchTag("AccountingRecordUnavailable", (cause) =>
              Effect.fail(
                cancellationError(
                  invoiceId,
                  "document_unavailable",
                  "The invoice document could not be read.",
                  cause
                )
              )
            )
          );
        if (!invoice) {
          return yield* cancellationError(
            invoiceId,
            "document_unavailable",
            "The invoice disappeared while crediting."
          );
        }

        const total = getInvoiceTotal(invoice.document);
        const priorRows = yield* txDb
          .select({ creditedAmount: invoicePartialCredits.creditedAmount })
          .from(invoicePartialCredits)
          .where(eq(invoicePartialCredits.invoiceId, invoiceId));
        const alreadyCredited = sumDecimalAmounts(
          priorRows.map((row) => row.creditedAmount)
        );
        const validated = validatePartialCreditAmount({
          amount: input.creditedAmount,
          invoiceTotal: total.amount,
          alreadyCredited,
        });
        if (!validated.ok) {
          return yield* cancellationError(
            invoiceId,
            "invalid_credit_amount",
            validated.reason === "must_be_less_than_remaining"
              ? "A partial credit amount must be less than the remaining invoice balance; cancel the invoice to reverse the full remaining balance."
              : "The partial credit amount must be a positive decimal amount."
          );
        }

        const resolvedEventAt = yield* resolveEventAt({
          invoiceId,
          invoiceIssuedAt: invoice.issuedAt,
          eventAt: input.eventAt,
          eventDate: input.eventDate,
        });

        const sentToCustomer = yield* checkCustomerNoticeConfirmation(
          txDb,
          invoiceId,
          input.confirmedCustomerNotice
        );

        const paid =
          getInvoiceSettlement(invoice.document, invoice.recordedPayment)
            ._tag === "Paid";
        const settlement = paid ? "refund_due" : "nothing_due";
        const recordedRefund = yield* readRecordedPaymentRefund(
          txDb,
          invoice.paymentAttemptId
        );
        const hasOtherCorrectiveDocumentForPaymentAttempt =
          yield* hasCorrectiveDocumentForPaymentAttempt(
            txDb,
            invoice.paymentAttemptId
          );
        const refundedAt = resolveAlreadyRefundedAt({
          cause: input.cause,
          settlement,
          currency: total.currency,
          creditedAmount: validated.normalized,
          recordedRefund,
          hasOtherCorrectiveDocumentForPaymentAttempt,
          withdrawalSubmittedAt:
            input.cause === "customer_withdrawal" ? resolvedEventAt : undefined,
        });

        const reference = { type: "invoiceId", id: invoiceId } as const;
        const sealer = yield* sealedPartialDocuments
          .sealer(reference)
          .pipe(
            Effect.mapError((cause) =>
              cancellationError(
                invoiceId,
                "persistence_failed",
                "The corrective document encryption key is unavailable.",
                cause
              )
            )
          );
        const allocated = yield* allocateAnnualNumber(
          correctiveDocumentNumberCounters
        ).pipe(
          Effect.catchTag("DocumentNumberAllocationError", ({ message }) =>
            Effect.fail(
              cancellationError(invoiceId, "persistence_failed", message)
            )
          )
        );
        const documentNumber = formatCorrectiveDocumentNumber({
          year: allocated.numberingYear,
          sequence: allocated.numberingSequence,
        });
        const document = yield* decodeCorrectiveDocument(
          correctiveDocumentFactory.make({
            invoice,
            cause: input.cause,
            actor: input.actor,
            documentNumber,
            issuedAt: allocated.issuedAt,
            eventAt: resolvedEventAt,
            refundedAt: refundedAt ?? undefined,
            partialCreditAmount: validated.normalized,
          })
        ).pipe(
          Effect.mapError(() =>
            cancellationError(
              invoiceId,
              "document_unavailable",
              "The corrective document schema is invalid."
            )
          )
        );

        const storedDocument = yield* decodeStoredPartialCreditDocument(
          toStoredPartialCreditDocument(document)
        ).pipe(
          Effect.mapError(() =>
            cancellationError(
              invoiceId,
              "document_unavailable",
              "The partial credit note compatibility payload is invalid."
            )
          )
        );

        const actorColumns = toActorColumns(input.actor);
        const insertedRows = yield* sealer
          .seal({
            reference,
            value: storedDocument,
            insert: (sealed) =>
              txDb
                .insert(invoicePartialCredits)
                .values({
                  invoiceId,
                  documentNumber,
                  numberingYear: allocated.numberingYear,
                  numberingSequence: allocated.numberingSequence,
                  creditedAmount: validated.normalized,
                  currency: total.currency,
                  cause: input.cause,
                  ...actorColumns,
                  requestId:
                    input.actor.source === "customer-withdrawal"
                      ? null
                      : (input.requestId ?? null),
                  keyId: sealed.keyId,
                  encryptedDocument: sealed.ciphertext,
                  issuedAt: allocated.issuedAt,
                  refundedAt: refundedAt ?? null,
                })
                .returning({ id: invoicePartialCredits.id }),
          })
          .pipe(
            Effect.mapError((cause) =>
              cancellationError(
                invoiceId,
                "persistence_failed",
                "The partial credit note could not be encrypted.",
                cause
              )
            )
          );
        const inserted = insertedRows[0];
        if (!inserted) {
          return yield* Effect.die(
            new Error("A partial credit note insert returned no row.")
          );
        }
        const partialCreditId = correctiveDocumentIdSchema.make(inserted.id);

        const owedAudiences = invoiceEmailDeliveryAudiences.filter(
          (audience) => audience === "internal" || sentToCustomer
        );
        const claims = yield* partialNoticeLedger.claimNew({
          partialCreditId,
          audiences: owedAudiences,
          claimedAt: allocated.issuedAt,
        });

        const recorded = yield* findPartialCredit(partialCreditId);
        if (!recorded) {
          return yield* Effect.die(
            new Error(
              "A partial credit note disappeared after it was recorded."
            )
          );
        }
        return {
          changed: true,
          record: recorded,
          claims,
        } satisfies InvoicePartialCreditRecording;
      });

      const recordForWithdrawal = Effect.fn(
        "InvoiceCancellationRepository.recordForWithdrawal"
      )(function* (
        input: Parameters<
          IInvoiceCancellationRepository["recordForWithdrawal"]
        >[0]
      ) {
        const { db: txDb } = yield* WorkspaceTransaction;
        const { invoiceId } = input;

        const [locked] = yield* txDb
          .select({ id: invoices.id })
          .from(invoices)
          .where(eq(invoices.id, invoiceId))
          .limit(1)
          .for("no key update");
        if (!locked) return null;

        const invoice = yield* reads
          .findById(invoiceId)
          .pipe(
            Effect.catchTag("AccountingRecordUnavailable", (cause) =>
              Effect.fail(
                cancellationError(
                  invoiceId,
                  "document_unavailable",
                  "The invoice document could not be read.",
                  cause
                )
              )
            )
          );
        if (!invoice) return null;

        const existingPartial = yield* findPartialCreditByWithdrawal({
          invoiceId,
          withdrawalId: input.withdrawalId,
        });
        if (existingPartial) {
          return {
            kind: "partial_credit",
            invoiceNumber: invoice.invoiceNumber,
            changed: false,
            record: existingPartial,
            claims: [],
          } satisfies WithdrawalInvoiceRepositoryRecording;
        }

        const existingCancellation = yield* find(invoiceId);
        if (existingCancellation) {
          return {
            kind: "full_cancellation",
            invoiceNumber: invoice.invoiceNumber,
            changed: false,
            record: existingCancellation,
            claims: [],
          } satisfies WithdrawalInvoiceRepositoryRecording;
        }

        const total = getInvoiceTotal(invoice.document);
        const priorRows = yield* txDb
          .select({ creditedAmount: invoicePartialCredits.creditedAmount })
          .from(invoicePartialCredits)
          .where(eq(invoicePartialCredits.invoiceId, invoiceId));
        const alreadyCredited = sumDecimalAmounts(
          priorRows.map((row) => row.creditedAmount)
        );
        const scope = resolveWithdrawalCreditNoteScope({
          invoiceTotal: total.amount,
          alreadyCredited,
          refundAmount: input.refundAmount,
          isFullWithdrawal: input.isFullWithdrawal,
        });
        if (scope.kind === "none") return null;

        if (scope.kind === "full_cancellation") {
          const recording = yield* record({
            invoiceId,
            cause: "customer_withdrawal",
            actor: input.actor,
            confirmedCustomerNotice: true,
            eventAt: input.submittedAt,
          });
          return {
            kind: "full_cancellation",
            invoiceNumber: invoice.invoiceNumber,
            ...recording,
          } satisfies WithdrawalInvoiceRepositoryRecording;
        }

        const recording = yield* recordPartialCredit({
          invoiceId,
          creditedAmount: scope.creditedAmount,
          cause: "customer_withdrawal",
          actor: input.actor,
          confirmedCustomerNotice: true,
          eventAt: input.submittedAt,
        });
        return {
          kind: "partial_credit",
          invoiceNumber: invoice.invoiceNumber,
          ...recording,
        } satisfies WithdrawalInvoiceRepositoryRecording;
      });

      const loadCorrectiveDocument = Effect.fn(
        "InvoiceCancellationRepository.loadCorrectiveDocument"
      )(function* (invoiceId: InvoiceId) {
        const opened = yield* sealedDocuments
          .open({
            reference: { type: "invoiceId", id: invoiceId },
            where: eq(correctiveDocuments.cancelledInvoiceId, invoiceId),
          })
          .pipe(
            Effect.catchTag("AccountingRecordUnavailable", (cause) =>
              Effect.fail(
                cancellationError(
                  invoiceId,
                  "document_unavailable",
                  "The corrective document could not be read.",
                  cause
                )
              )
            )
          );
        if (!opened) return null;
        const [cancellation] = yield* db
          .select({ withdrawalId: invoiceCancellations.withdrawalId })
          .from(invoiceCancellations)
          .where(eq(invoiceCancellations.invoiceId, invoiceId))
          .limit(1);
        return hydrateFullCancellationDocument({
          document: opened.value,
          eventAt: opened.plaintext.eventAt,
          refundedAt: opened.plaintext.refundedAt,
          priorCorrectiveDocumentNumbers:
            opened.plaintext.priorCorrectiveDocumentNumbers,
          withdrawalId: cancellation?.withdrawalId ?? null,
        });
      });

      const loadPartialCreditDocument = Effect.fn(
        "InvoiceCancellationRepository.loadPartialCreditDocument"
      )(function* (partialCreditId: CorrectiveDocumentId) {
        const opened = yield* sealedPartialDocuments
          .open({
            reference: { type: "correctiveDocumentId", id: partialCreditId },
            where: eq(invoicePartialCredits.id, partialCreditId),
          })
          .pipe(
            Effect.catchTag("AccountingRecordUnavailable", (cause) =>
              Effect.fail(
                new InvoiceCancellationError({
                  code: "document_unavailable",
                  invoiceId: null,
                  message: "The partial credit note could not be read.",
                  cause: censorLogValue(cause),
                })
              )
            )
          );
        return opened
          ? hydratePartialCreditDocument({
              document: opened.value,
              refundedAt: opened.plaintext.refundedAt,
            })
          : null;
      });

      const isInvoiceSentToCustomer = Effect.fnUntraced(function* (
        invoiceId: InvoiceId
      ) {
        const [delivery] = yield* db
          .select({ acceptedAt: invoiceEmailDeliveries.acceptedAt })
          .from(invoiceEmailDeliveries)
          .where(
            and(
              eq(invoiceEmailDeliveries.invoiceId, invoiceId),
              eq(invoiceEmailDeliveries.audience, "customer")
            )
          )
          .limit(1);
        return delivery?.acceptedAt != null;
      });

      const isCustomerNoticeOwed = Effect.fnUntraced(function* (
        invoiceId: InvoiceId
      ) {
        const [owed] = yield* db
          .select({ id: invoiceCancellationNoticeDeliveries.id })
          .from(invoiceCancellationNoticeDeliveries)
          .where(
            and(
              eq(invoiceCancellationNoticeDeliveries.invoiceId, invoiceId),
              eq(invoiceCancellationNoticeDeliveries.audience, "customer")
            )
          )
          .limit(1);
        if (owed) return true;
        return yield* isInvoiceSentToCustomer(invoiceId);
      });

      const isCustomerPartialCreditNoticeOwed = Effect.fnUntraced(function* (
        invoiceId: InvoiceId,
        partialCreditId: CorrectiveDocumentId
      ) {
        const [owed] = yield* db
          .select({ id: invoicePartialCreditNoticeDeliveries.id })
          .from(invoicePartialCreditNoticeDeliveries)
          .where(
            and(
              eq(
                invoicePartialCreditNoticeDeliveries.partialCreditId,
                partialCreditId
              ),
              eq(invoicePartialCreditNoticeDeliveries.audience, "customer")
            )
          )
          .limit(1);
        if (owed) return true;
        return yield* isInvoiceSentToCustomer(invoiceId);
      });

      const claimNotice = Effect.fn(
        "InvoiceCancellationRepository.claimNotice"
      )(function* ({
        invoiceId,
        audience,
      }: Parameters<IInvoiceCancellationRepository["claimNotice"]>[0]) {
        return yield* transaction(
          Effect.gen(function* () {
            const [invoice] = yield* db
              .select({ id: invoices.id })
              .from(invoices)
              .where(eq(invoices.id, invoiceId))
              .limit(1)
              .for("share");
            if (!invoice) return null;
            const [cancellation] = yield* db
              .select({ invoiceId: invoiceCancellations.invoiceId })
              .from(invoiceCancellations)
              .where(eq(invoiceCancellations.invoiceId, invoiceId))
              .limit(1);
            if (!cancellation) return null;
            if (
              audience === "customer" &&
              !(yield* isCustomerNoticeOwed(invoiceId))
            ) {
              return null;
            }
            const claim = yield* noticeLedger.claim({ invoiceId, audience });
            return claim && { audience, ...claim };
          })
        );
      });

      const claimPartialCreditNotice = Effect.fn(
        "InvoiceCancellationRepository.claimPartialCreditNotice"
      )(function* ({
        partialCreditId,
        audience,
      }: Parameters<
        IInvoiceCancellationRepository["claimPartialCreditNotice"]
      >[0]) {
        return yield* transaction(
          Effect.gen(function* () {
            const [credit] = yield* db
              .select({ invoiceId: invoicePartialCredits.invoiceId })
              .from(invoicePartialCredits)
              .where(eq(invoicePartialCredits.id, partialCreditId))
              .limit(1);
            if (!credit) return null;
            const [invoice] = yield* db
              .select({ id: invoices.id })
              .from(invoices)
              .where(eq(invoices.id, credit.invoiceId))
              .limit(1)
              .for("share");
            if (!invoice) return null;
            if (
              audience === "customer" &&
              !(yield* isCustomerPartialCreditNoticeOwed(
                credit.invoiceId,
                partialCreditId
              ))
            ) {
              return null;
            }
            const claim = yield* partialNoticeLedger.claim({
              partialCreditId,
              audience,
            });
            return claim && { audience, ...claim };
          })
        );
      });

      return {
        record,
        recordPartialCredit,
        recordForWithdrawal,
        find,
        findMany,
        findPartialCredit,
        findPartialCreditsForInvoices,
        findPartialCreditByWithdrawal,
        listPartialCreditIdsForInvoice,
        loadCorrectiveDocument,
        loadPartialCreditDocument,
        claimNotice,
        claimPartialCreditNotice,
        markNoticeAccepted: Effect.fn(
          "InvoiceCancellationRepository.markNoticeAccepted"
        )(noticeLedger.markAccepted),
        markNoticeFailed: Effect.fn(
          "InvoiceCancellationRepository.markNoticeFailed"
        )(noticeLedger.markFailed),
        markPartialCreditNoticeAccepted: Effect.fn(
          "InvoiceCancellationRepository.markPartialCreditNoticeAccepted"
        )(partialNoticeLedger.markAccepted),
        markPartialCreditNoticeFailed: Effect.fn(
          "InvoiceCancellationRepository.markPartialCreditNoticeFailed"
        )(partialNoticeLedger.markFailed),
      } satisfies IInvoiceCancellationRepository;
    })
  );
}

const toCancellationActorColumns = (actor: InvoiceCorrectionActor) =>
  actor.source === "customer-withdrawal"
    ? {
        actorAccountId: null,
        actorAccountEmail: customerWithdrawalCompatibilityActor,
        source: "admin-ui" as const,
        withdrawalId: actor.withdrawalId,
      }
    : {
        actorAccountId: actor.administrator.accountId,
        actorAccountEmail: actor.administrator.email,
        source: actor.source,
        withdrawalId: null,
      };

const toActorColumns = (actor: InvoiceCorrectionActor) =>
  actor.source === "customer-withdrawal"
    ? {
        actorAccountId: null,
        actorAccountEmail: null,
        source: actor.source,
        withdrawalId: actor.withdrawalId,
      }
    : {
        actorAccountId: actor.administrator.accountId,
        actorAccountEmail: actor.administrator.email,
        source: actor.source,
        withdrawalId: null,
      };

/**
 * The notice state per audience. A customer notice owed (the customer's
 * invoice email was accepted) but never claimed reads as failed, so it is
 * retried rather than reported as not owed.
 */
const summarizeNotices = (
  notices: readonly {
    readonly audience: InvoiceEmailDeliveryAudience;
    readonly state: InvoiceNoticeStatus;
    readonly stale: boolean;
  }[],
  customerNoticeOwed: boolean
): InvoiceNoticeSummary => {
  const statusOf = (audience: InvoiceEmailDeliveryAudience) =>
    notices.find((notice) => notice.audience === audience)?.state;
  const customer =
    statusOf("customer") ?? (customerNoticeOwed ? "failed" : "not_owed");
  const internal = statusOf("internal") ?? "not_owed";
  return {
    customer,
    internal,
    needsAttention:
      customer === "failed" ||
      notices.some(({ stale, state }) => stale || state === "failed"),
  };
};
