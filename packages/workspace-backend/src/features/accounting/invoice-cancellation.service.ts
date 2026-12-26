import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { CorrectiveDocumentId } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import {
  InvoiceCancellationError,
  type InvoiceCancellationRecord,
  type InvoiceNoticeSummary,
  type InvoicePartialCreditRecord,
  isCustomerCancellationNoticeOwed,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import {
  type InvoiceId,
  invoiceIdSchema,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  remainingInvoiceAmount,
  resolveSuggestedPartialCreditAmount,
  resolveWithdrawalCreditNoteScope,
  sumDecimalAmounts,
} from "@deskohub/workspace-domain/features/accounting/partial-refund-credit-note-policy";
import type { AdministrationActor } from "@deskohub/workspace-domain/features/administrators/administration-source";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { WithdrawalId } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { currentPlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq } from "drizzle-orm";
import { BigDecimal, Context, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../db/database.service";
import {
  invoices,
  orders,
  paymentAttempts,
  type ReservationState,
  workspaceReservations,
} from "../../db/schema";
import { AccountingStorage } from "./accounting-storage";
import { invoiceCancellationNoticesLiveOverDatabase } from "./backend/invoice-cancellation-notice-delivery";
import {
  type Invoice,
  type InvoicedPass,
  InvoiceRepository,
} from "./invoice.repository";
import {
  type InvoiceCancellationRecording,
  InvoiceCancellationRepository,
  type InvoiceNoticeClaim,
  type InvoicePartialCreditRecording,
} from "./invoice-cancellation.repository";
import { InvoiceCancellationNotices } from "./invoice-cancellation-notices";
import { isEntryPackInvoiceDocument } from "./invoice-document-schema";
import { InvoiceEmailDeliveryRepository } from "./invoice-email-delivery.repository";
import { getInvoiceTotal } from "./invoice-settlement";
import {
  type OwedInvoiceEmails,
  owedEmailsAfterDelivery,
  owedEmailsAfterFailure,
} from "./owed-invoice-emails";

/**
 * What cancelling or partially crediting the invoice would do, read before
 * any write. The workflows recheck each fact under their locks.
 */
export interface InvoiceCancellationPlan {
  readonly invoice: {
    readonly id: InvoiceId;
    readonly invoiceNumber: InvoiceNumber;
    readonly reservationId: WorkspaceReservationId | null;
    /** Already cancelled: cancelling again changes nothing. */
    readonly cancelled: boolean;
    readonly total: string;
    readonly currency: string;
    /** Sum of partial credit notes already issued against this invoice. */
    readonly creditedAmount: string;
    /** Uncredited balance remaining on this invoice (`0.00` once cancelled). */
    readonly remainingAmount: string;
  };
  /**
   * `owed` when the invoice email was ever accepted for the customer or is
   * being delivered to them: the customer then gets a corrective notice.
   */
  readonly customerNotice: "owed" | "not_owed";
  /**
   * The billed reservation's part: `cancels_reservation` while it is live,
   * so the invoice is cancelled with it; `already_cancelled` (or `none` for
   * a manual or pass invoice) cancels the invoice alone.
   */
  readonly reservation:
    | "none"
    | "cancels_reservation"
    | "already_cancelled"
    | "cancellation_in_progress";
  /**
   * The valid pass the invoice bills, started or not. Cancelling the invoice
   * leaves it active, and the pass is never invoiced again automatically.
   */
  readonly passStaysActive: InvoicedPass["product"] | null;
  /** True when the invoice is live and has a positive remaining balance. */
  readonly partialCreditAllowed: boolean;
  /**
   * Pre-filled partial credit amount when the invoice's payment attempt
   * records a partial refund that has not yet been credited in full.
   */
  readonly suggestedCreditAmount: string | null;
}

/** A reservation invoice's cancellation, recorded with its reservation. */
export interface ReservationInvoiceRecording
  extends InvoiceCancellationRecording {
  readonly invoiceNumber: InvoiceNumber;
}

/** What a customer withdrawal recorded for an issued invoice. */
export type WithdrawalInvoiceRecording =
  | ({
      readonly kind: "full_cancellation";
      readonly invoiceNumber: InvoiceNumber;
    } & InvoiceCancellationRecording)
  | ({
      readonly kind: "partial_credit";
      readonly invoiceNumber: InvoiceNumber;
    } & InvoicePartialCreditRecording);

/** The cancellation an invoice workflow ended with. */
export interface InvoiceCancellationOutcome {
  readonly outcome: "cancelled" | "already_cancelled";
  readonly cancellation: InvoiceCancellationRecord;
}

/** The partial credit note an invoice workflow ended with. */
export interface InvoicePartialCreditOutcome {
  readonly outcome: "credited" | "already_credited";
  readonly partialCredit: InvoicePartialCreditRecord;
}

type NoticeDelivery = {
  readonly changed: boolean;
  /** What was sent, also when `changed` is false because one notice failed. */
  readonly owed: OwedInvoiceEmails;
  readonly notices: InvoiceNoticeSummary;
};

export interface IInvoiceCancellationService {
  readonly plan: (
    invoiceId: InvoiceId
  ) => Effect.Effect<InvoiceCancellationPlan, InvoiceCancellationError>;
  /** The plan for the reservation's live invoice; `null` without one. */
  readonly planForReservation: (
    reservationId: WorkspaceReservationId
  ) => Effect.Effect<InvoiceCancellationPlan | null, InvoiceCancellationError>;
  /**
   * Cancels an invoice that bills no live reservation: a manual or pass
   * invoice, or one whose reservation is already cancelled. Reverses the
   * remaining uncredited balance if partial credit notes already exist.
   */
  readonly cancelStandalone: (input: {
    readonly invoiceId: InvoiceId;
    readonly actor: AdministrationActor;
    readonly confirmedCustomerNotice: boolean;
  }) => Effect.Effect<InvoiceCancellationOutcome, InvoiceCancellationError>;
  /**
   * Issues a partial credit note reducing a live invoice by a strictly
   * positive amount less than its remaining balance. Does not cancel the
   * invoice or its reservation.
   */
  readonly creditStandalone: (input: {
    readonly invoiceId: InvoiceId;
    readonly amount: string;
    readonly actor: AdministrationActor;
    readonly confirmedCustomerNotice: boolean;
    readonly requestId?: string;
  }) => Effect.Effect<InvoicePartialCreditOutcome, InvoiceCancellationError>;
  /**
   * Cancels the reservation's live invoice inside the caller's transaction,
   * which has just cancelled the reservation. `null` when it has none.
   */
  readonly recordForReservation: (input: {
    readonly reservationId: WorkspaceReservationId;
    readonly actor: AdministrationActor;
  }) => Effect.Effect<
    ReservationInvoiceRecording | null,
    InvoiceCancellationError,
    WorkspaceTransaction
  >;
  /**
   * Records the full cancellation or partial credit note owed by a customer
   * withdrawal of a reservation inside the caller's transaction. Returns
   * `null` when the reservation has no live invoice or when a partial
   * withdrawal refunds nothing.
   */
  readonly recordForWithdrawal: (input: {
    readonly reservationId: WorkspaceReservationId;
    readonly withdrawalId: WithdrawalId;
    readonly accountId: CustomerAccountId;
    readonly refundAmount: Pick<Money, "value" | "exponent">;
    readonly isFullWithdrawal: boolean;
    readonly submittedAt: Temporal.Instant;
  }) => Effect.Effect<
    WithdrawalInvoiceRecording | null,
    InvoiceCancellationError,
    WorkspaceTransaction
  >;
  /**
   * Ensures a reservation withdrawal's corrective document exists (idempotent
   * on `(invoiceId, withdrawalId)`) and delivers any pending/failed notices.
   * Safe to repeat on settlement retries after a crash.
   */
  readonly reconcileForWithdrawal: (input: {
    readonly reservationId: WorkspaceReservationId;
    readonly withdrawalId: WithdrawalId;
    readonly accountId: CustomerAccountId;
    readonly refundAmount: Pick<Money, "value" | "exponent">;
    readonly isFullWithdrawal: boolean;
    readonly submittedAt: Temporal.Instant;
  }) => Effect.Effect<void, InvoiceCancellationError>;
  /**
   * Ensures a pass withdrawal's corrective document exists for the pass
   * order's invoice (full cancellation or partial credit note under
   * `PARTIAL_REFUND_CREDIT_NOTE_RULE`) and delivers any owed notices. Safe to
   * repeat on settlement retries or late pass invoice issuance.
   */
  readonly reconcileForPassWithdrawal: (input: {
    readonly orderId: OrderId;
    readonly withdrawalId: WithdrawalId;
    readonly accountId: CustomerAccountId;
    readonly refundAmount: Pick<Money, "value" | "exponent">;
    readonly isFullWithdrawal: boolean;
    readonly submittedAt: Temporal.Instant;
  }) => Effect.Effect<void, InvoiceCancellationError>;
  /**
   * Sends the notices a full-cancellation recording claimed. A failed notice
   * is logged and reported in the summary, never as a failure.
   */
  readonly deliverNotices: (
    recording: Pick<InvoiceCancellationRecording, "claims" | "record">
  ) => Effect.Effect<NoticeDelivery>;
  /**
   * Sends the notices a partial-credit recording claimed. A failed notice is
   * logged and reported in the summary, never as a failure.
   */
  readonly deliverPartialCreditNotices: (
    recording: Pick<InvoicePartialCreditRecording, "claims" | "record">
  ) => Effect.Effect<NoticeDelivery>;
  /**
   * Sends the notices claimed by a withdrawal recording (full or partial).
   */
  readonly deliverWithdrawalNotices: (
    recording: WithdrawalInvoiceRecording | null
  ) => Effect.Effect<void>;
  /**
   * Claims and sends every owed notice of a cancelled invoice (and any
   * partial credit notes on it) that failed or outlived its lease.
   */
  readonly retryNotices: (
    invoiceId: InvoiceId
  ) => Effect.Effect<NoticeDelivery, InvoiceCancellationError>;
  /**
   * Claims and sends every owed notice of one partial credit note that failed
   * or outlived its lease.
   */
  readonly retryPartialCreditNotices: (input: {
    readonly invoiceId: InvoiceId;
    readonly partialCreditId: CorrectiveDocumentId;
  }) => Effect.Effect<NoticeDelivery, InvoiceCancellationError>;
}

export class InvoiceCancellationService extends Context.Service<
  InvoiceCancellationService,
  IInvoiceCancellationService
>()("@deskohub-workspace/accounting/InvoiceCancellationService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const invoiceRepository = yield* InvoiceRepository;
      const deliveryLedger = yield* InvoiceEmailDeliveryRepository;
      const cancellations = yield* InvoiceCancellationRepository;
      const notices = yield* InvoiceCancellationNotices;

      const readReservationState = Effect.fn(
        "InvoiceCancellationService.readReservationState"
      )(function* (
        invoiceId: InvoiceId,
        reservationId: WorkspaceReservationId
      ) {
        const [row] = yield* db
          .select({ state: workspaceReservations.reservationState })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, reservationId))
          .limit(1)
          .pipe(Effect.mapError(persistenceFailed(invoiceId)));
        return row?.state ?? null;
      });

      const readPaymentRefund = Effect.fn(
        "InvoiceCancellationService.readPaymentRefund"
      )(function* (invoice: Invoice) {
        if (!invoice.paymentAttemptId) return null;
        const [attempt] = yield* db
          .select({
            refundState: paymentAttempts.refundState,
            refundedAmountValue: paymentAttempts.refundedAmountValue,
            refundTargetValue: paymentAttempts.refundTargetValue,
            amountExponent: paymentAttempts.amountExponent,
          })
          .from(paymentAttempts)
          .where(
            eq(
              paymentAttempts.id,
              paymentAttemptIdSchema.make(invoice.paymentAttemptId)
            )
          )
          .limit(1)
          .pipe(Effect.mapError(persistenceFailed(invoice.id)));
        if (!attempt) return null;
        let refundedValue: number | null = null;
        if (attempt.refundState === "refunded") {
          refundedValue = attempt.refundedAmountValue;
        } else if (attempt.refundState === "required") {
          refundedValue =
            attempt.refundTargetValue ?? attempt.refundedAmountValue;
        }
        if (refundedValue === null || refundedValue <= 0) return null;
        return { value: refundedValue, exponent: attempt.amountExponent };
      });

      const readPassStayingActive = Effect.fn(
        "InvoiceCancellationService.readPassStayingActive"
      )(function* (invoice: Invoice) {
        if (!isEntryPackInvoiceDocument(invoice.document)) return null;
        const passes = yield* invoiceRepository
          .findInvoicedPasses([invoice])
          .pipe(Effect.mapError(persistenceFailed(invoice.id)));
        const pass = passes.get(invoice.document.orderId);
        const today = yield* currentPlainDate(
          workspaceSiteConstants.location.timeZone
        );
        // A pass keeps its active status after its last day.
        return pass?.status === "active" &&
          Temporal.PlainDate.compare(today, pass.validUntil) < 0
          ? pass.product
          : null;
      });

      const planFor = Effect.fn("InvoiceCancellationService.planFor")(
        function* (invoice: Invoice) {
          const statuses = yield* deliveryLedger
            .status([invoice.id])
            .pipe(Effect.mapError(persistenceFailed(invoice.id)));
          const reservationId =
            invoice.workspaceReservationId === null
              ? null
              : workspaceReservationIdSchema.make(
                  invoice.workspaceReservationId
                );
          const reservationState = reservationId
            ? yield* readReservationState(invoice.id, reservationId)
            : null;
          const total = getInvoiceTotal(invoice.document);
          const creditedAmount = sumDecimalAmounts(
            invoice.partialCredits.map((credit) => credit.creditedAmount)
          );
          const remaining =
            invoice.cancellation !== null
              ? "0.00"
              : remainingInvoiceAmount({
                  invoiceTotal: total.amount,
                  alreadyCredited: creditedAmount,
                });
          const partialCreditAllowed =
            invoice.cancellation === null &&
            BigDecimal.isPositive(BigDecimal.fromStringUnsafe(remaining));
          const paymentRefund = partialCreditAllowed
            ? yield* readPaymentRefund(invoice)
            : null;
          const suggestedCreditAmount = partialCreditAllowed
            ? resolveSuggestedPartialCreditAmount({
                invoiceTotal: total.amount,
                alreadyCredited: creditedAmount,
                refundedAmount: paymentRefund,
              })
            : null;

          return {
            invoice: {
              id: invoice.id,
              invoiceNumber: invoice.invoiceNumber,
              reservationId,
              cancelled: invoice.cancellation !== null,
              total: total.amount,
              currency: total.currency,
              creditedAmount,
              remainingAmount: remaining,
            },
            customerNotice: toCustomerNotice(statuses.get(invoice.id)),
            reservation: toReservationPart(reservationId, reservationState),
            passStaysActive: yield* readPassStayingActive(invoice),
            partialCreditAllowed,
            suggestedCreditAmount,
          } satisfies InvoiceCancellationPlan;
        }
      );

      const readFailed =
        (invoiceId: InvoiceId | null) =>
        (cause: { readonly _tag: string }): InvoiceCancellationError =>
          cause._tag === "AccountingRecordUnavailable"
            ? new InvoiceCancellationError({
                code: "document_unavailable",
                invoiceId,
                message: "The invoice document could not be read.",
                cause,
              })
            : persistenceFailed(invoiceId)(cause);

      const plan = Effect.fn("InvoiceCancellationService.plan")(function* (
        invoiceId: InvoiceId
      ) {
        const invoice = yield* invoiceRepository
          .findById(invoiceId)
          .pipe(Effect.mapError(readFailed(invoiceId)));
        if (!invoice) {
          return yield* new InvoiceCancellationError({
            code: "not_found",
            invoiceId,
            message: "The invoice does not exist.",
          });
        }
        return yield* planFor(invoice);
      });

      const planForReservation = Effect.fn(
        "InvoiceCancellationService.planForReservation"
      )(function* (reservationId: WorkspaceReservationId) {
        const invoice = yield* invoiceRepository
          .findLiveByReservationId(reservationId)
          .pipe(Effect.mapError(readFailed(null)));
        return invoice ? yield* planFor(invoice) : null;
      });

      const findCancellation = (invoiceId: InvoiceId) =>
        cancellations
          .find(invoiceId)
          .pipe(Effect.mapError(persistenceFailed(invoiceId)));

      const deliverNotices = Effect.fn(
        "InvoiceCancellationService.deliverNotices"
      )(function* ({
        claims,
        record,
      }: Pick<InvoiceCancellationRecording, "claims" | "record">) {
        if (claims.length === 0) {
          return {
            changed: false,
            notices: record.notices,
            owed: owedEmailsAfterDelivery({
              changed: false,
              needsAttention: record.notices.needsAttention,
            }),
          };
        }
        return yield* notices
          .deliver({ invoiceId: record.invoiceId, claims })
          .pipe(
            Effect.map(
              (delivery): NoticeDelivery => ({
                ...delivery,
                owed: owedEmailsAfterDelivery({
                  changed: delivery.changed,
                  needsAttention: delivery.notices.needsAttention,
                }),
              })
            ),
            Effect.catch((cause) =>
              Effect.logWarning(
                "Invoice cancellation notice delivery needs attention",
                { cause, invoiceId: record.invoiceId }
              ).pipe(
                Effect.andThen(cancellations.find(record.invoiceId)),
                Effect.map((latest) => (latest ?? record).notices),
                Effect.orElseSucceed(() => ({
                  ...record.notices,
                  needsAttention: true,
                })),
                Effect.map((latest) => ({
                  changed: false,
                  notices: latest,
                  owed: owedEmailsAfterFailure(cause),
                }))
              )
            )
          );
      });

      const deliverPartialCreditNotices = Effect.fn(
        "InvoiceCancellationService.deliverPartialCreditNotices"
      )(function* ({
        claims,
        record,
      }: Pick<InvoicePartialCreditRecording, "claims" | "record">) {
        if (claims.length === 0 || !notices.deliverPartialCredit) {
          return {
            changed: false,
            notices: record.notices,
            owed: owedEmailsAfterDelivery({
              changed: false,
              needsAttention: record.notices.needsAttention,
            }),
          };
        }
        return yield* notices
          .deliverPartialCredit({
            invoiceId: record.invoiceId,
            partialCreditId: record.id,
            claims,
          })
          .pipe(
            Effect.map(
              (delivery): NoticeDelivery => ({
                ...delivery,
                owed: owedEmailsAfterDelivery({
                  changed: delivery.changed,
                  needsAttention: delivery.notices.needsAttention,
                }),
              })
            ),
            Effect.catch((cause) =>
              Effect.logWarning(
                "Partial credit note notice delivery needs attention",
                {
                  cause,
                  invoiceId: record.invoiceId,
                  partialCreditId: record.id,
                }
              ).pipe(
                Effect.andThen(cancellations.findPartialCredit(record.id)),
                Effect.map((latest) => (latest ?? record).notices),
                Effect.orElseSucceed(() => ({
                  ...record.notices,
                  needsAttention: true,
                })),
                Effect.map((latest) => ({
                  changed: false,
                  notices: latest,
                  owed: owedEmailsAfterFailure(cause),
                }))
              )
            )
          );
      });

      const deliverWithdrawalNotices = Effect.fn(
        "InvoiceCancellationService.deliverWithdrawalNotices"
      )(function* (recording: WithdrawalInvoiceRecording | null) {
        if (!recording) return;
        if (recording.kind === "full_cancellation") {
          yield* deliverNotices(recording);
        } else {
          yield* deliverPartialCreditNotices(recording);
        }
      });

      const cancelStandalone = Effect.fn(
        "InvoiceCancellationService.cancelStandalone"
      )(function* (input: {
        readonly invoiceId: InvoiceId;
        readonly actor: AdministrationActor;
        readonly confirmedCustomerNotice: boolean;
      }) {
        const { invoiceId } = input;
        const recording = yield* transaction(
          Effect.gen(function* () {
            yield* requireNoLiveReservation(invoiceId);
            return yield* cancellations.record({
              invoiceId,
              cause: "invoice_cancellation",
              actor: input.actor,
              confirmedCustomerNotice: input.confirmedCustomerNotice,
            });
          })
        ).pipe(Effect.mapError(asCancellationError(invoiceId)));
        yield* deliverNotices(recording);
        return {
          outcome: recording.changed ? "cancelled" : "already_cancelled",
          cancellation:
            (yield* findCancellation(invoiceId)) ?? recording.record,
        } satisfies InvoiceCancellationOutcome;
      });

      const creditStandalone = Effect.fn(
        "InvoiceCancellationService.creditStandalone"
      )(function* (input: {
        readonly invoiceId: InvoiceId;
        readonly amount: string;
        readonly actor: AdministrationActor;
        readonly confirmedCustomerNotice: boolean;
        readonly requestId?: string;
      }) {
        const { invoiceId } = input;
        const recording = yield* transaction(
          cancellations.recordPartialCredit({
            invoiceId,
            creditedAmount: input.amount,
            cause: "partial_credit",
            actor: input.actor,
            confirmedCustomerNotice: input.confirmedCustomerNotice,
            requestId: input.requestId,
          })
        ).pipe(Effect.mapError(asCancellationError(invoiceId)));
        yield* deliverPartialCreditNotices(recording);
        const latest = yield* cancellations
          .findPartialCredit(recording.record.id)
          .pipe(Effect.mapError(persistenceFailed(invoiceId)));
        return {
          outcome: recording.changed ? "credited" : "already_credited",
          partialCredit: latest ?? recording.record,
        } satisfies InvoicePartialCreditOutcome;
      });

      const requireNoLiveReservation = Effect.fn(
        "InvoiceCancellationService.requireNoLiveReservation"
      )(function* (invoiceId: InvoiceId) {
        const { db: txDb } = yield* WorkspaceTransaction;
        const [billed] = yield* txDb
          .select({ reservationId: invoices.workspaceReservationId })
          .from(invoices)
          .where(eq(invoices.id, invoiceId))
          .limit(1);
        if (!billed?.reservationId) return;
        const [reservation] = yield* txDb
          .select({ state: workspaceReservations.reservationState })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, billed.reservationId))
          .limit(1)
          .for("update");
        if (!reservation || reservation.state === "cancelled") return;
        if (yield* cancellations.find(invoiceId)) return;
        return yield* new InvoiceCancellationError(
          reservation.state === "cancelling"
            ? {
                code: "reservation_cancellation_in_progress",
                invoiceId,
                message:
                  "The invoice's reservation is being cancelled. Try again once that finishes.",
              }
            : {
                code: "reservation_confirmation_required",
                invoiceId,
                message:
                  "The invoice bills a live reservation, which must be cancelled with it.",
              }
        );
      });

      const recordForReservation = Effect.fn(
        "InvoiceCancellationService.recordForReservation"
      )(function* (input: {
        readonly reservationId: WorkspaceReservationId;
        readonly actor: AdministrationActor;
      }) {
        const live = yield* invoiceRepository
          .findLiveByReservationId(input.reservationId)
          .pipe(Effect.mapError(readFailed(null)));
        if (!live) return null;
        const recording = yield* cancellations
          .record({
            invoiceId: live.id,
            cause: "reservation_cancellation",
            actor: input.actor,
            confirmedCustomerNotice: true,
          })
          .pipe(Effect.mapError(asCancellationError(live.id)));
        return {
          ...recording,
          invoiceNumber: live.invoiceNumber,
        } satisfies ReservationInvoiceRecording;
      });

      const recordWithdrawalForInvoice = Effect.fnUntraced(function* (input: {
        readonly invoice: Invoice;
        readonly withdrawalId: WithdrawalId;
        readonly accountId: CustomerAccountId;
        readonly refundAmount: Pick<Money, "value" | "exponent">;
        readonly isFullWithdrawal: boolean;
        readonly submittedAt: Temporal.Instant;
      }) {
        const { invoice } = input;
        const actor = {
          source: "customer-withdrawal" as const,
          customerAccountId: input.accountId,
          withdrawalId: input.withdrawalId,
        };
        const existingPartial = yield* cancellations
          .findPartialCreditByWithdrawal({
            invoiceId: invoice.id,
            withdrawalId: input.withdrawalId,
          })
          .pipe(Effect.mapError(persistenceFailed(invoice.id)));
        if (existingPartial) {
          return {
            kind: "partial_credit",
            invoiceNumber: invoice.invoiceNumber,
            changed: false,
            record: existingPartial,
            claims: [],
          } satisfies WithdrawalInvoiceRecording;
        }
        if (invoice.cancellation !== null) {
          const existingCancellation = yield* findCancellation(invoice.id);
          if (existingCancellation) {
            return {
              kind: "full_cancellation",
              invoiceNumber: invoice.invoiceNumber,
              changed: false,
              record: existingCancellation,
              claims: [],
            } satisfies WithdrawalInvoiceRecording;
          }
          return null;
        }

        const total = getInvoiceTotal(invoice.document);
        const alreadyCredited = sumDecimalAmounts(
          invoice.partialCredits.map((credit) => credit.creditedAmount)
        );
        const scope = resolveWithdrawalCreditNoteScope({
          invoiceTotal: total.amount,
          alreadyCredited,
          refundAmount: input.refundAmount,
          isFullWithdrawal: input.isFullWithdrawal,
        });
        if (scope.kind === "none") return null;

        if (scope.kind === "full_cancellation") {
          const recording = yield* cancellations
            .record({
              invoiceId: invoice.id,
              cause: "customer_withdrawal",
              actor,
              confirmedCustomerNotice: true,
              eventAt: input.submittedAt,
            })
            .pipe(Effect.mapError(asCancellationError(invoice.id)));
          return {
            kind: "full_cancellation",
            invoiceNumber: invoice.invoiceNumber,
            ...recording,
          } satisfies WithdrawalInvoiceRecording;
        }

        const recording = yield* cancellations
          .recordPartialCredit({
            invoiceId: invoice.id,
            creditedAmount: scope.creditedAmount,
            cause: "customer_withdrawal",
            actor,
            confirmedCustomerNotice: true,
            eventAt: input.submittedAt,
          })
          .pipe(Effect.mapError(asCancellationError(invoice.id)));
        return {
          kind: "partial_credit",
          invoiceNumber: invoice.invoiceNumber,
          ...recording,
        } satisfies WithdrawalInvoiceRecording;
      });

      const recordForWithdrawal = Effect.fn(
        "InvoiceCancellationService.recordForWithdrawal"
      )(function* (input: {
        readonly reservationId: WorkspaceReservationId;
        readonly withdrawalId: WithdrawalId;
        readonly accountId: CustomerAccountId;
        readonly refundAmount: Pick<Money, "value" | "exponent">;
        readonly isFullWithdrawal: boolean;
        readonly submittedAt: Temporal.Instant;
      }) {
        const latest = yield* invoiceRepository
          .findLatestByReservationId(input.reservationId)
          .pipe(Effect.mapError(readFailed(null)));
        if (!latest) return null;
        return yield* recordWithdrawalForInvoice({
          invoice: latest,
          withdrawalId: input.withdrawalId,
          accountId: input.accountId,
          refundAmount: input.refundAmount,
          isFullWithdrawal: input.isFullWithdrawal,
          submittedAt: input.submittedAt,
        });
      });

      const retryCancellationNoticesInternal = Effect.fnUntraced(function* (
        record: InvoiceCancellationRecord
      ) {
        const claims: InvoiceNoticeClaim[] = [];
        for (const audience of ["customer", "internal"] as const) {
          const claim = yield* cancellations
            .claimNotice({ invoiceId: record.invoiceId, audience })
            .pipe(Effect.mapError(persistenceFailed(record.invoiceId)));
          if (claim) claims.push(claim);
        }
        return yield* deliverNotices({ claims, record });
      });

      const retryPartialCreditNoticesInternal = Effect.fnUntraced(function* (
        record: InvoicePartialCreditRecord
      ) {
        const claims: InvoiceNoticeClaim[] = [];
        for (const audience of ["customer", "internal"] as const) {
          const claim = yield* cancellations
            .claimPartialCreditNotice({
              partialCreditId: record.id,
              audience,
            })
            .pipe(Effect.mapError(persistenceFailed(record.invoiceId)));
          if (claim) claims.push(claim);
        }
        return yield* deliverPartialCreditNotices({ claims, record });
      });

      const deliverOrRetryWithdrawalRecording = Effect.fnUntraced(function* (
        recording: WithdrawalInvoiceRecording | null
      ) {
        if (!recording) return;
        if (recording.changed) {
          yield* deliverWithdrawalNotices(recording);
          return;
        }
        // Already recorded (e.g. retry after crash during notice delivery):
        // retry only any pending/failed notices belonging to this withdrawal.
        if (
          recording.kind === "full_cancellation" &&
          recording.record.notices.needsAttention
        ) {
          yield* retryCancellationNoticesInternal(recording.record);
        } else if (
          recording.kind === "partial_credit" &&
          recording.record.notices.needsAttention
        ) {
          yield* retryPartialCreditNoticesInternal(recording.record);
        }
      });

      const reconcileForWithdrawal = Effect.fn(
        "InvoiceCancellationService.reconcileForWithdrawal"
      )(function* (input: {
        readonly reservationId: WorkspaceReservationId;
        readonly withdrawalId: WithdrawalId;
        readonly accountId: CustomerAccountId;
        readonly refundAmount: Pick<Money, "value" | "exponent">;
        readonly isFullWithdrawal: boolean;
        readonly submittedAt: Temporal.Instant;
      }) {
        const recording = yield* transaction(
          Effect.gen(function* () {
            const { db: txDb } = yield* WorkspaceTransaction;
            yield* txDb
              .select({ id: workspaceReservations.id })
              .from(workspaceReservations)
              .where(eq(workspaceReservations.id, input.reservationId))
              .limit(1)
              .for("update");
            return yield* recordForWithdrawal(input);
          })
        ).pipe(Effect.mapError(asCancellationError(null)));
        yield* deliverOrRetryWithdrawalRecording(recording);
      });

      const reconcileForPassWithdrawal = Effect.fn(
        "InvoiceCancellationService.reconcileForPassWithdrawal"
      )(function* (input: {
        readonly orderId: OrderId;
        readonly withdrawalId: WithdrawalId;
        readonly accountId: CustomerAccountId;
        readonly refundAmount: Pick<Money, "value" | "exponent">;
        readonly isFullWithdrawal: boolean;
        readonly submittedAt: Temporal.Instant;
      }) {
        const recording = yield* transaction(
          Effect.gen(function* () {
            const { db: txDb } = yield* WorkspaceTransaction;
            // Same lock order as `InvoiceRepository.issueEntryPack`:
            // orders FOR NO KEY UPDATE -> invoices FOR NO KEY UPDATE -> counter.
            const [order] = yield* txDb
              .select({ id: orders.id })
              .from(orders)
              .where(
                and(
                  eq(orders.id, input.orderId),
                  eq(orders.kind, "pass-purchase")
                )
              )
              .limit(1)
              .for("no key update");
            if (!order) return null;

            const [passInvoiceRow] = yield* txDb
              .select({ id: invoices.id })
              .from(invoices)
              .innerJoin(
                paymentAttempts,
                eq(paymentAttempts.id, invoices.paymentAttemptId)
              )
              .where(eq(paymentAttempts.orderId, input.orderId))
              .limit(1);
            if (!passInvoiceRow) return null;

            const passInvoiceId = invoiceIdSchema.make(passInvoiceRow.id);
            const invoice = yield* invoiceRepository
              .findById(passInvoiceId)
              .pipe(Effect.mapError(readFailed(passInvoiceId)));
            if (!invoice) return null;

            return yield* recordWithdrawalForInvoice({
              invoice,
              withdrawalId: input.withdrawalId,
              accountId: input.accountId,
              refundAmount: input.refundAmount,
              isFullWithdrawal: input.isFullWithdrawal,
              submittedAt: input.submittedAt,
            });
          })
        ).pipe(Effect.mapError(asCancellationError(null)));
        yield* deliverOrRetryWithdrawalRecording(recording);
      });

      const retryNotices = Effect.fn("InvoiceCancellationService.retryNotices")(
        function* (invoiceId: InvoiceId) {
          const record = yield* findCancellation(invoiceId);
          const partialCredits =
            (yield* cancellations
              .findPartialCreditsForInvoices([invoiceId])
              .pipe(Effect.mapError(persistenceFailed(invoiceId)))).get(
              invoiceId
            ) ?? [];
          if (!record && partialCredits.length === 0) {
            return yield* new InvoiceCancellationError({
              code: "not_found",
              invoiceId,
              message: "The invoice has no corrective documents.",
            });
          }

          let lastDelivery: NoticeDelivery | null = null;
          let anyChanged = false;
          for (const credit of partialCredits) {
            if (!credit.notices.needsAttention) continue;
            const delivery = yield* retryPartialCreditNoticesInternal(credit);
            anyChanged ||= delivery.changed;
            lastDelivery = delivery;
          }
          if (record) {
            const delivery = yield* retryCancellationNoticesInternal(record);
            anyChanged ||= delivery.changed;
            return { ...delivery, changed: anyChanged };
          }
          if (lastDelivery) {
            return { ...lastDelivery, changed: anyChanged };
          }
          const latestCredit = partialCredits.at(-1);
          if (!latestCredit) {
            return yield* new InvoiceCancellationError({
              code: "not_found",
              invoiceId,
              message: "The invoice has no corrective documents.",
            });
          }
          return {
            changed: false,
            notices: latestCredit.notices,
            owed: owedEmailsAfterDelivery({
              changed: false,
              needsAttention: latestCredit.notices.needsAttention,
            }),
          };
        }
      );

      const retryPartialCreditNotices = Effect.fn(
        "InvoiceCancellationService.retryPartialCreditNotices"
      )(function* (input: {
        readonly invoiceId: InvoiceId;
        readonly partialCreditId: CorrectiveDocumentId;
      }) {
        const record = yield* cancellations
          .findPartialCredit(input.partialCreditId)
          .pipe(Effect.mapError(persistenceFailed(input.invoiceId)));
        if (!record || record.invoiceId !== input.invoiceId) {
          return yield* new InvoiceCancellationError({
            code: "not_found",
            invoiceId: input.invoiceId,
            message: "The partial credit note was not found.",
          });
        }
        return yield* retryPartialCreditNoticesInternal(record);
      });

      return {
        cancelStandalone,
        creditStandalone,
        deliverNotices,
        deliverPartialCreditNotices,
        deliverWithdrawalNotices,
        plan,
        planForReservation,
        reconcileForPassWithdrawal,
        reconcileForWithdrawal,
        recordForReservation,
        recordForWithdrawal,
        retryNotices,
        retryPartialCreditNotices,
      } satisfies IInvoiceCancellationService;
    })
  );

  /** Over the caller's database, with live storage and notices. */
  static LiveOverDatabase = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        AccountingStorage.LiveOverDatabase,
        InvoiceEmailDeliveryRepository.Default,
        invoiceCancellationNoticesLiveOverDatabase
      )
    )
  );
  static Live = this.LiveOverDatabase.pipe(
    Layer.provide(WorkspaceDatabase.Default)
  );
}

const toCustomerNotice = (
  summary: Parameters<typeof isCustomerCancellationNoticeOwed>[0] | undefined
): InvoiceCancellationPlan["customerNotice"] =>
  summary && isCustomerCancellationNoticeOwed(summary) ? "owed" : "not_owed";

const toReservationPart = (
  reservationId: WorkspaceReservationId | null,
  state: ReservationState | null
): InvoiceCancellationPlan["reservation"] => {
  if (!reservationId) return "none";
  if (state === "cancelled" || state === null) return "already_cancelled";
  if (state === "cancelling") return "cancellation_in_progress";
  return "cancels_reservation";
};

const persistenceFailed =
  (invoiceId: InvoiceId | null) =>
  (cause: unknown): InvoiceCancellationError =>
    new InvoiceCancellationError({
      code: "persistence_failed",
      invoiceId,
      message: "The invoice cancellation could not be read or recorded.",
      cause,
    });

const asCancellationError =
  (invoiceId: InvoiceId | null) =>
  (cause: unknown): InvoiceCancellationError =>
    cause instanceof InvoiceCancellationError
      ? cause
      : persistenceFailed(invoiceId)(cause);
