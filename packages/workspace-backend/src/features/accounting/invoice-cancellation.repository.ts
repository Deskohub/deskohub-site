import { formatCorrectiveDocumentNumber } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import {
  type InvoiceCancellationCause,
  InvoiceCancellationError,
  type InvoiceCancellationRecord,
  type InvoiceNoticeStatus,
  type InvoiceNoticeSummary,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { InvoiceEmailDeliveryAudience } from "@deskohub/workspace-domain/features/accounting/invoice-email-delivery";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import type { AdministrationActor } from "@deskohub/workspace-domain/features/administrators/administration-source";
import { censorLogValue } from "@deskohub/workspace-telemetry/censorship";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../db/database.service";
import {
  correctiveDocumentNumberCounters,
  correctiveDocuments,
  invoiceCancellationNoticeDeliveries,
  invoiceCancellations,
  invoiceEmailDeliveries,
  invoiceEmailDeliveryAudiences,
  invoices,
} from "../../db/schema";
import type { DatabaseQueryError } from "../../db/sql-constraint";
import { CorrectiveDocuments } from "./accounting-document-factories";
import { sealedCorrectiveDocuments } from "./corrective-document-reads";
import {
  type CorrectiveDocument,
  decodeCorrectiveDocument,
} from "./corrective-document-schema";
import { allocateAnnualNumber } from "./document-numbering";
import {
  type AcceptedInvoiceDelivery,
  type FailedInvoiceDelivery,
  type InvoiceDeliveryClaim,
  makeInvoiceDeliveryLedger,
} from "./invoice-delivery-ledger";
import { makeInvoiceReads } from "./invoice-reads";

/** A cancellation notice this worker may send: its audience and attempt. */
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

export interface IInvoiceCancellationRepository {
  /**
   * Cancels the invoice once, inside the caller's transaction: it locks the
   * invoice row, issues the corrective document under the next `WS-OD`
   * number, and claims the notices owed (the customer's when the invoice
   * email was ever accepted for them, the internal copy always). Cancelling a
   * cancelled invoice records nothing and returns the existing cancellation.
   * It fails `confirmation_stale` when a customer notice is owed or the
   * customer's invoice email is still in flight and the caller didn't confirm
   * the notice. The caller locks and checks a reservation first.
   */
  readonly record: (input: {
    readonly invoiceId: InvoiceId;
    readonly cause: InvoiceCancellationCause;
    readonly actor: AdministrationActor;
    readonly confirmedCustomerNotice: boolean;
  }) => Effect.Effect<
    InvoiceCancellationRecording,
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
  /**
   * Decrypts the corrective document; `null` for a live invoice. A document
   * that can't be read fails `document_unavailable`; a failing database
   * fails as itself.
   */
  readonly loadCorrectiveDocument: (
    invoiceId: InvoiceId
  ) => Effect.Effect<
    CorrectiveDocument | null,
    InvoiceCancellationError | EffectDrizzleQueryError
  >;
  /**
   * Claims the audience's notice of a cancelled invoice: a first claim when
   * none exists, or another attempt after a failure or an expired lease.
   * `null` when it was accepted, another worker holds it, the invoice isn't
   * cancelled, or it isn't owed: a customer notice is first claimed only once
   * the customer's invoice email was accepted, as when that acceptance lands
   * after the cancellation. It waits for a cancellation being recorded.
   */
  readonly claimNotice: (input: {
    readonly invoiceId: InvoiceId;
    readonly audience: InvoiceEmailDeliveryAudience;
  }) => Effect.Effect<InvoiceNoticeClaim | null, DatabaseQueryError>;
  /**
   * Records the claimed attempt as accepted. An attempt another claim has
   * superseded only records that the notice was accepted.
   */
  readonly markNoticeAccepted: (
    accepted: AcceptedInvoiceDelivery
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly markNoticeFailed: (
    failed: FailedInvoiceDelivery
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
      const reads = yield* makeInvoiceReads;
      const correctiveDocumentFactory = yield* CorrectiveDocuments;
      const noticeLedger = makeInvoiceDeliveryLedger(
        db,
        invoiceCancellationNoticeDeliveries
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
          const notices =
            rows.length === 0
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
                      rows.map(({ invoiceId }) => invoiceId)
                    )
                  );
          const sentToCustomer =
            rows.length === 0
              ? []
              : yield* db
                  .select({ invoiceId: invoiceEmailDeliveries.invoiceId })
                  .from(invoiceEmailDeliveries)
                  .where(
                    and(
                      inArray(
                        invoiceEmailDeliveries.invoiceId,
                        rows.map(({ invoiceId }) => invoiceId)
                      ),
                      eq(invoiceEmailDeliveries.audience, "customer"),
                      isNotNull(invoiceEmailDeliveries.acceptedAt)
                    )
                  );
          const customerNoticeOwed = new Set(
            sentToCustomer.map(({ invoiceId }) => invoiceId)
          );
          const noticesByInvoice = Map.groupBy(
            notices,
            ({ invoiceId }) => invoiceId
          );
          return new Map(
            rows.map((row): [InvoiceId, InvoiceCancellationRecord] => [
              row.invoiceId,
              {
                invoiceId: row.invoiceId,
                cancelledAt: row.cancelledAt,
                cause: row.cause,
                correctiveDocumentNumber: row.correctiveDocumentNumber,
                correctiveDocumentIssuedAt: row.correctiveDocumentIssuedAt,
                source: row.source,
                actor: {
                  accountId: row.actorAccountId,
                  email: row.actorAccountEmail,
                },
                notices: summarizeNotices(
                  noticesByInvoice.get(row.invoiceId) ?? [],
                  customerNoticeOwed.has(row.invoiceId)
                ),
              },
            ])
          );
        }
      );

      const find = Effect.fn("InvoiceCancellationRepository.find")(function* (
        invoiceId: InvoiceId
      ) {
        return (yield* findMany([invoiceId])).get(invoiceId) ?? null;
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

      const record = Effect.fn("InvoiceCancellationRepository.record")(
        function* (
          input: Parameters<IInvoiceCancellationRepository["record"]>[0]
        ) {
          const { db } = yield* WorkspaceTransaction;
          const { invoiceId } = input;

          // A row lock fires no update trigger. NO KEY UPDATE serializes
          // cancellations without blocking delivery-ledger foreign keys.
          const [locked] = yield* db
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

          // A failing database leaves as its own error, like every other
          // statement here.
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

          const [customerDelivery] = yield* db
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
          const customerEmailInFlight =
            customerDelivery?.state === "processing";
          if (
            (sentToCustomer || customerEmailInFlight) &&
            !input.confirmedCustomerNotice
          ) {
            return yield* cancellationError(
              invoiceId,
              "confirmation_stale",
              "The invoice was sent to the customer since the cancellation was confirmed."
            );
          }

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

          yield* db.insert(invoiceCancellations).values({
            invoiceId,
            cancelledAt: allocated.issuedAt,
            cause: input.cause,
            actorAccountId: input.actor.administrator.accountId,
            actorAccountEmail: input.actor.administrator.email,
            source: input.actor.source,
          });
          yield* sealer
            .seal({
              reference,
              value: document,
              insert: (sealed) =>
                db.insert(correctiveDocuments).values({
                  cancelledInvoiceId: invoiceId,
                  documentNumber,
                  numberingYear: allocated.numberingYear,
                  numberingSequence: allocated.numberingSequence,
                  keyId: sealed.keyId,
                  encryptedDocument: sealed.ciphertext,
                  issuedAt: allocated.issuedAt,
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
        return opened?.value ?? null;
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

      const claimNotice = Effect.fn(
        "InvoiceCancellationRepository.claimNotice"
      )(function* ({
        invoiceId,
        audience,
      }: Parameters<IInvoiceCancellationRepository["claimNotice"]>[0]) {
        return yield* transaction(
          Effect.gen(function* () {
            // The share lock waits for a cancellation recording on the
            // invoice row, so a late acceptance never misses it.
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
            // The customer is owed a notice only once their invoice email
            // was accepted; an owed notice is retried whatever happens later.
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

      return {
        record,
        find,
        findMany,
        loadCorrectiveDocument,
        claimNotice,
        markNoticeAccepted: Effect.fn(
          "InvoiceCancellationRepository.markNoticeAccepted"
        )(noticeLedger.markAccepted),
        markNoticeFailed: Effect.fn(
          "InvoiceCancellationRepository.markNoticeFailed"
        )(noticeLedger.markFailed),
      } satisfies IInvoiceCancellationRepository;
    })
  );
}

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
