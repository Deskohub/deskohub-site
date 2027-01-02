import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { InvoiceBuyer } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";
import {
  formatInvoiceNumber,
  getInvoiceNumberingYear,
  getInvoiceVariableSymbol,
  type InvoiceNumber,
} from "@deskohub/workspace-domain/features/accounting/invoice";
import {
  InvoicePaymentError,
  type RecordedInvoicePayment,
} from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import {
  type InvoiceId,
  invoiceIdSchema,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { getReservationInvoiceBuyer } from "@deskohub/workspace-domain/features/accounting/reservation-invoice-buyer";
import type { AdministratorAccountActor } from "@deskohub/workspace-domain/features/administrators/account-role";
import type { AdministrationActor } from "@deskohub/workspace-domain/features/administrators/administration-source";
import {
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentPlainDate,
  type PlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, exists, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Data, Effect, Layer, Match, Schema } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  invoiceCancellations,
  invoiceNumberCounters,
  invoicePayments,
  invoices,
  manualInvoiceActors,
  orders,
  paymentAttempts,
  workspaceReservations,
} from "../../db/schema";
import { WorkspaceLocks } from "../../db/workspace-locks";
import type { ReadLimitExceededError } from "../../shared/backend/read-limit";
import { isWithdrawnReservation } from "../reservation/backend/withdrawn-reservation";
import { isFulfilledReservation } from "../reservation/fulfilled-reservation";
import {
  isWithdrawnInFull,
  passContractKinds,
} from "../withdrawal/backend/withdrawn-contracts";
import { PassPurchaseInvoiceDocuments } from "./accounting-document-factories";
import { AccountingDocumentSnapshots } from "./accounting-document-snapshots";
import { allocateAnnualNumber } from "./document-numbering";
import {
  invoiceBuyerSchema,
  makeInvoiceDocument,
  makeManualInvoiceDocument,
} from "./invoice-document";
import {
  type InvoiceDocument,
  invoiceDocumentSchema,
  isManualInvoiceDocument,
  type ManualInvoiceDocument,
} from "./invoice-document-schema";
import {
  asReservationInvoice,
  isChainTail,
  makeInvoiceReads,
  sealedInvoiceDocuments,
} from "./invoice-reads";
import type {
  Invoice,
  InvoicedPass,
  InvoiceMetadata,
  InvoiceSelection,
  ReservationInvoice,
  UnreadableInvoice,
} from "./invoice-record";
import { getInvoiceSettlement } from "./invoice-settlement";
import {
  isInvoiceCurrencyPayable,
  type ManualInvoiceInput,
  ManualInvoiceValidationError,
  manualInvoiceInputSchema,
  type NormalizedManualInvoiceInput,
  normalizeManualInvoiceInput,
} from "./manual-invoice";
import {
  type AccountingRecordReference,
  type AccountingRecordSealer,
  AccountingRecordUnavailable,
} from "./sealed-accounting-json";

export type {
  Invoice,
  InvoicedPass,
  InvoiceMetadata,
  InvoiceSelection,
  ReservationInvoice,
  UnreadableInvoice,
} from "./invoice-record";

class InvoiceEligibilityError extends Data.TaggedError(
  "InvoiceEligibilityError"
)<{
  readonly paymentAttemptId: string;
  /** Set when the reservation is being cancelled or is cancelled. */
  readonly reason?: "reservation_cancelled";
  readonly message: string;
}> {}

class ManualInvoiceConflictError extends Data.TaggedError(
  "ManualInvoiceConflictError"
)<{
  readonly invoiceId: string;
  readonly message: string;
}> {}

interface InvoiceIssuance {
  readonly invoice: Invoice;
  readonly changed: boolean;
}

interface ReservationInvoiceIssuance extends InvoiceIssuance {
  readonly invoice: ReservationInvoice;
}

export interface ManualInvoiceIssuance extends InvoiceIssuance {
  readonly invoice: Invoice & {
    readonly workspaceReservationId: null;
    readonly paymentAttemptId: null;
    readonly document: ManualInvoiceDocument;
  };
}

export interface InvoicePaymentRecording {
  readonly payment: RecordedInvoicePayment;
  /** False when the same payment was already recorded; nothing changed. */
  readonly changed: boolean;
}

export type InvoiceRepositoryError =
  | AccountingRecordUnavailable
  | EffectDrizzleQueryError
  | InvoiceEligibilityError
  | ManualInvoiceConflictError
  | ManualInvoiceValidationError
  | SqlError;

type ManualInvoiceIssueInput = ManualInvoiceInput & {
  readonly issuedBy: AdministratorAccountActor;
};

export interface IInvoiceRepository {
  readonly issueEntryPack: (input: {
    readonly orderId: OrderId;
    readonly paymentAttemptId: PaymentAttemptId;
  }) => Effect.Effect<InvoiceId | null, InvoiceRepositoryError>;
  readonly findById: (
    invoiceId: string
  ) => Effect.Effect<
    Invoice | null,
    EffectDrizzleQueryError | AccountingRecordUnavailable
  >;
  /** The payment attempt's live invoice: the one not cancelled. */
  readonly findLiveByPaymentAttemptId: (
    paymentAttemptId: string
  ) => Effect.Effect<
    ReservationInvoice | null,
    EffectDrizzleQueryError | AccountingRecordUnavailable
  >;
  /** The payment attempt's most recently issued invoice, cancelled or not. */
  readonly findLatestByPaymentAttemptId: (
    paymentAttemptId: string
  ) => Effect.Effect<
    ReservationInvoice | null,
    EffectDrizzleQueryError | AccountingRecordUnavailable
  >;
  /** The reservation's live invoice; the database allows at most one. */
  readonly findLiveByReservationId: (
    reservationId: WorkspaceReservationId
  ) => Effect.Effect<
    ReservationInvoice | null,
    EffectDrizzleQueryError | AccountingRecordUnavailable
  >;
  /** The tail of the reservation's replacement chain, cancelled or not. */
  readonly findLatestByReservationId: (
    reservationId: WorkspaceReservationId
  ) => Effect.Effect<
    ReservationInvoice | null,
    EffectDrizzleQueryError | AccountingRecordUnavailable
  >;
  /**
   * Issues the reservation invoice of the payment attempt. A retry returns
   * the live invoice. When the reservation's latest invoice is cancelled, it
   * issues a replacement with a new number that links its predecessor. It
   * refuses while the reservation is being cancelled or is cancelled.
   */
  readonly issue: (input: {
    readonly paymentAttemptId: string;
    readonly buyer: InvoiceBuyer;
    readonly provenance?: {
      readonly source: "reservation-request" | "post-order-link";
    };
  }) => Effect.Effect<ReservationInvoiceIssuance, InvoiceRepositoryError>;
  /**
   * Issues a manual invoice and records the administrator account that
   * issued it in the same transaction. A retry returns the issued invoice.
   */
  readonly issueManual: (
    input: ManualInvoiceIssueInput
  ) => Effect.Effect<ManualInvoiceIssuance, InvoiceRepositoryError>;
  /**
   * Records that a manual invoice issued as unpaid was paid, and when. It
   * takes the invoice row lock that cancelling takes, so an invoice is never
   * recorded as paid after its cancellation. Repeating the recorded date
   * changes nothing; another date is refused.
   */
  readonly recordPayment: (input: {
    readonly invoiceId: InvoiceId;
    readonly paidOn: PlainDate;
    readonly actor: AdministrationActor;
  }) => Effect.Effect<
    InvoicePaymentRecording,
    | AccountingRecordUnavailable
    | EffectDrizzleQueryError
    | InvoicePaymentError
    | SqlError
  >;
  /**
   * Finds one invoice of the Dotypos customer; another customer's invoice,
   * an unknown id, and text that is no invoice id all read as `null`.
   */
  readonly findForCustomer: (
    dotyposCustomerId: DotyposCustomerId,
    invoiceId: string
  ) => Effect.Effect<
    Invoice | null,
    EffectDrizzleQueryError | AccountingRecordUnavailable
  >;
  /**
   * Decrypts the Dotypos customer's invoices, newest issue first, and no
   * other customer's.
   */
  readonly listForCustomer: (
    dotyposCustomerId: DotyposCustomerId
  ) => Effect.Effect<
    readonly Invoice[],
    EffectDrizzleQueryError | AccountingRecordUnavailable
  >;
  /**
   * Decrypts the Dotypos customer's invoices, oldest issue first, and no
   * other customer's. Fails with `ReadLimitExceededError` before decrypting
   * any invoice when the customer has more than `limit`.
   */
  readonly listBoundedForCustomer: (input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly limit: number;
  }) => Effect.Effect<
    readonly Invoice[],
    | EffectDrizzleQueryError
    | ReadLimitExceededError
    | AccountingRecordUnavailable
  >;
  /**
   * The Dotypos customer's invoice metadata, oldest issue first, scoped by
   * the invoice's own customer column. Decrypts nothing. Fails with
   * `ReadLimitExceededError`, returning no rows, when the customer has more
   * than `limit` invoices.
   */
  readonly listMetadataForCustomer: (input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly limit: number;
  }) => Effect.Effect<
    readonly InvoiceMetadata[],
    | EffectDrizzleQueryError
    | ReadLimitExceededError
    | AccountingRecordUnavailable
  >;
  /** The invoices the selection matches, newest first. Decrypts nothing. */
  readonly findIds: (
    selection?: InvoiceSelection
  ) => Effect.Effect<readonly InvoiceId[], EffectDrizzleQueryError>;
  /**
   * Decrypts every invoice the selection matches; one that cannot be opened
   * fails the listing.
   */
  readonly list: (
    selection?: InvoiceSelection
  ) => Effect.Effect<
    readonly Invoice[],
    EffectDrizzleQueryError | AccountingRecordUnavailable
  >;
  /**
   * Decrypts the invoices as `list` does, except that an invoice whose
   * document cannot be opened is returned apart, from its unencrypted
   * columns, instead of failing the listing.
   */
  readonly listWithUnreadable: (selection?: InvoiceSelection) => Effect.Effect<
    {
      readonly readable: readonly Invoice[];
      readonly unreadable: readonly UnreadableInvoice[];
    },
    EffectDrizzleQueryError | AccountingRecordUnavailable
  >;
  /** The linked profiles of the recorded issuers who still have active accounts. */
  readonly findManualIssuerProfileLinks: (
    invoiceIds: readonly InvoiceId[]
  ) => Effect.Effect<
    readonly {
      readonly invoiceId: InvoiceId;
      readonly customerId: DotyposCustomerId;
    }[],
    EffectDrizzleQueryError
  >;
  /** The passes the given invoices bill, by order; none for other invoices. */
  readonly findInvoicedPasses: (
    stored: readonly Pick<Invoice, "document">[]
  ) => Effect.Effect<
    ReadonlyMap<OrderId, InvoicedPass>,
    EffectDrizzleQueryError
  >;
  readonly getSuggestedVariableSymbol: () => Effect.Effect<
    string,
    EffectDrizzleQueryError
  >;
}

interface InvoiceNumbering {
  readonly sealer: AccountingRecordSealer<InvoiceDocument>;
  readonly issuedAt: Temporal.Instant;
  readonly numberingYear: number;
  readonly numberingSequence: number;
  readonly invoiceNumber: InvoiceNumber;
}

export class InvoiceRepository extends Context.Service<
  InvoiceRepository,
  IInvoiceRepository
>()("@deskohub-workspace/accounting/InvoiceRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      const accountingSnapshots = yield* AccountingDocumentSnapshots;
      const sealedDocuments = yield* sealedInvoiceDocuments;
      const reads = yield* makeInvoiceReads;
      const passPurchaseInvoiceDocuments = yield* PassPurchaseInvoiceDocuments;
      const { findById, findLiveByPaymentAttemptId } = reads;

      /**
       * Takes the next number of the issue year's counter, together with the
       * active key that will encrypt the invoice. Runs in the issuing
       * transaction, so a rollback returns the number.
       */
      const allocateInvoiceNumber = Effect.fnUntraced(function* (
        reference: AccountingRecordReference
      ) {
        const sealer = yield* sealedDocuments.sealer(reference);
        const allocated = yield* allocateAnnualNumber(
          invoiceNumberCounters
        ).pipe(
          Effect.catchTag("DocumentNumberAllocationError", ({ message }) =>
            Effect.fail(
              new AccountingRecordUnavailable({
                operation: "load",
                reference,
                message,
              })
            )
          )
        );

        return {
          sealer,
          issuedAt: allocated.issuedAt,
          numberingYear: allocated.numberingYear,
          numberingSequence: allocated.numberingSequence,
          invoiceNumber: formatInvoiceNumber({
            year: allocated.numberingYear,
            sequence: allocated.numberingSequence,
          }),
        } satisfies InvoiceNumbering;
      });

      const insertEncryptedInvoice = (input: {
        readonly reference: AccountingRecordReference;
        readonly source: Pick<
          typeof invoices.$inferInsert,
          | "id"
          | "workspaceReservationId"
          | "paymentAttemptId"
          | "dotyposCustomerId"
          | "replacesInvoiceId"
        >;
        readonly numbering: InvoiceNumbering;
        readonly document: InvoiceDocument;
      }) =>
        input.numbering.sealer.seal({
          reference: input.reference,
          value: input.document,
          insert: (sealed) =>
            db
              .insert(invoices)
              .values({
                ...input.source,
                invoiceNumber: input.numbering.invoiceNumber,
                numberingYear: input.numbering.numberingYear,
                numberingSequence: input.numbering.numberingSequence,
                keyId: sealed.keyId,
                encryptedDocument: sealed.ciphertext,
                issuedAt: input.numbering.issuedAt,
              })
              .returning({ id: invoices.id }),
        });

      const issueEntryPack = Effect.fn("InvoiceRepository.issueEntryPack")(
        function* ({
          orderId,
          paymentAttemptId,
        }: Parameters<IInvoiceRepository["issueEntryPack"]>[0]) {
          const source =
            yield* accountingSnapshots.findPassPurchase(paymentAttemptId);
          if (!source || source.orderId !== orderId) {
            return yield* wrapInvoiceEligibilityError(
              paymentAttemptId,
              "The Entry pack accounting snapshot is unavailable."
            );
          }
          const buyer = getReservationInvoiceBuyer({
            billing: source.billing,
            customerName: source.buyer.legalName,
          });
          if (!buyer) return null;

          return yield* transaction(
            Effect.gen(function* () {
              const [paid] = yield* db
                .select({
                  paidAt: orders.paidAt,
                  withdrawnInFull: sql<boolean>`${isWithdrawnInFull(passContractKinds, orders.id)}`,
                })
                .from(orders)
                .innerJoin(
                  paymentAttempts,
                  and(
                    eq(paymentAttempts.id, orders.activePaymentAttemptId),
                    eq(paymentAttempts.orderId, orders.id)
                  )
                )
                .where(
                  and(
                    eq(orders.id, orderId),
                    eq(orders.kind, "pass-purchase"),
                    eq(orders.paymentState, "paid"),
                    eq(orders.dotyposCustomerId, source.dotyposCustomerId),
                    eq(paymentAttempts.id, paymentAttemptId),
                    eq(paymentAttempts.state, "paid")
                  )
                )
                .for("no key update", { of: orders });
              if (!paid?.paidAt) {
                return yield* wrapInvoiceEligibilityError(
                  paymentAttemptId,
                  "Only the active paid Entry pack attempt can be invoiced."
                );
              }
              const [issued] = yield* db
                .select({ id: invoices.id })
                .from(invoices)
                .where(eq(invoices.paymentAttemptId, paymentAttemptId))
                .limit(1);
              if (issued) return invoiceIdSchema.make(issued.id);
              // A pass that was already withdrawn in full before its invoice
              // was issued never receives a late invoice.
              if (paid.withdrawnInFull) return null;

              const reference = {
                type: "paymentAttemptId",
                id: paymentAttemptId,
              } satisfies AccountingRecordReference;
              const numbering = yield* allocateInvoiceNumber(reference);
              const document = passPurchaseInvoiceDocuments.make({
                source,
                buyer,
                paymentAttemptId,
                invoiceNumber: numbering.invoiceNumber,
                issuedAt: numbering.issuedAt,
                paidAt: paid.paidAt,
              });
              const [inserted] = yield* insertEncryptedInvoice({
                reference,
                source: {
                  paymentAttemptId,
                  dotyposCustomerId: source.dotyposCustomerId,
                },
                numbering,
                document,
              });
              if (!inserted) {
                return yield* new AccountingRecordUnavailable({
                  operation: "load",
                  reference,
                  message: "Issued Entry pack invoice returned no row.",
                });
              }
              return invoiceIdSchema.make(inserted.id);
            })
          );
        }
      );

      const issue = Effect.fn("InvoiceRepository.issue")(function* (input: {
        readonly paymentAttemptId: string;
        readonly buyer: InvoiceBuyer;
        readonly provenance?: {
          readonly source: "reservation-request" | "post-order-link";
        };
      }) {
        const paymentAttemptId = paymentAttemptIdSchema.make(
          input.paymentAttemptId
        );
        const alreadyIssued =
          yield* findLiveByPaymentAttemptId(paymentAttemptId);
        if (alreadyIssued) {
          return { invoice: alreadyIssued, changed: false };
        }

        const source = yield* accountingSnapshots.find(paymentAttemptId);
        if (!source) {
          return yield* new InvoiceEligibilityError({
            paymentAttemptId,
            message: "A payment-time accounting snapshot is required.",
          });
        }

        const buyer = yield* Schema.decodeUnknownEffect(invoiceBuyerSchema, {
          onExcessProperty: "error",
        })(input.buyer).pipe(
          Effect.mapError(
            () =>
              new InvoiceEligibilityError({
                paymentAttemptId,
                message: "Complete invoice buyer billing details are required.",
              })
          )
        );

        const outcome = yield* transaction(
          Effect.gen(function* () {
            const [locked] = yield* db
              .select({
                reservationId: workspaceReservations.id,
                reservationPaymentState: workspaceReservations.paymentState,
                activePaymentAttemptId:
                  workspaceReservations.activePaymentAttemptId,
                dotyposCustomerId: workspaceReservations.dotyposCustomerId,
                dotyposReservationId:
                  workspaceReservations.dotyposReservationId,
                paidAt: workspaceReservations.paidAt,
                fulfilledAt: workspaceReservations.fulfilledAt,
                reservationState: workspaceReservations.reservationState,
                paymentAttemptState: paymentAttempts.state,
                withdrawn: sql<boolean>`${isWithdrawnReservation}`,
              })
              .from(paymentAttempts)
              .innerJoin(
                workspaceReservations,
                eq(workspaceReservations.id, paymentAttempts.orderId)
              )
              .where(eq(paymentAttempts.id, paymentAttemptId))
              .limit(1)
              .for("update");

            if (!locked) {
              return yield* wrapInvoiceEligibilityError(
                paymentAttemptId,
                "The payment attempt does not exist."
              );
            }

            // The reservation row lock serializes issuances, so the chain
            // tail read here stays the tail.
            const [latest] = yield* db
              .select({
                id: invoices.id,
                paymentAttemptId: invoices.paymentAttemptId,
                cancelled: exists(
                  db
                    .select({ invoiceId: invoiceCancellations.invoiceId })
                    .from(invoiceCancellations)
                    .where(eq(invoiceCancellations.invoiceId, invoices.id))
                ),
              })
              .from(invoices)
              .where(
                and(
                  eq(invoices.workspaceReservationId, locked.reservationId),
                  isChainTail
                )
              )
              .limit(1);

            if (latest && !latest.cancelled) {
              if (latest.paymentAttemptId !== paymentAttemptId) {
                return yield* wrapInvoiceEligibilityError(
                  paymentAttemptId,
                  "The reservation was invoiced from a different payment attempt."
                );
              }

              return { invoiceId: latest.id, changed: false };
            }

            if (isCancellingReservation(locked) || locked.withdrawn) {
              return yield* new InvoiceEligibilityError({
                paymentAttemptId,
                reason: "reservation_cancelled",
                message:
                  "A reservation that is being cancelled or is cancelled can't be invoiced.",
              });
            }

            if (!isActivePaidAttempt(locked, paymentAttemptId)) {
              return yield* wrapInvoiceEligibilityError(
                paymentAttemptId,
                "Only the active paid attempt of a paid reservation can be invoiced."
              );
            }

            if (!isFulfilledReservation(locked)) {
              return yield* wrapInvoiceEligibilityError(
                paymentAttemptId,
                "Only a reservation whose access code has been delivered can be invoiced."
              );
            }

            if (!snapshotMatchesLockedReservation(source, locked)) {
              return yield* wrapInvoiceEligibilityError(
                paymentAttemptId,
                "The accounting snapshot does not match the paid reservation."
              );
            }

            const reference = {
              type: "paymentAttemptId",
              id: paymentAttemptId,
            } satisfies AccountingRecordReference;
            const numbering = yield* allocateInvoiceNumber(reference);
            const document = yield* Schema.decodeUnknownEffect(
              invoiceDocumentSchema,
              { onExcessProperty: "error" }
            )(
              makeInvoiceDocument({
                source,
                buyer,
                paymentAttemptId,
                invoiceNumber: numbering.invoiceNumber,
                issuedAt: numbering.issuedAt,
                fulfilledAt: locked.fulfilledAt,
                paidAt: locked.paidAt,
                provenance: input.provenance,
              })
            ).pipe(
              Effect.mapError(
                () =>
                  new AccountingRecordUnavailable({
                    operation: "validate",
                    reference,
                    message: "Invoice schema is invalid.",
                  })
              )
            );

            const [inserted] = yield* insertEncryptedInvoice({
              reference,
              source: {
                workspaceReservationId: locked.reservationId,
                paymentAttemptId,
                dotyposCustomerId: locked.dotyposCustomerId,
                // A cancelled tail is replaced; the root has no predecessor.
                replacesInvoiceId: latest
                  ? invoiceIdSchema.make(latest.id)
                  : null,
              },
              numbering,
              document,
            });
            if (!inserted) {
              return yield* new AccountingRecordUnavailable({
                operation: "load",
                reference,
                message: "Issued invoice returned no row.",
              });
            }

            return { invoiceId: inserted.id, changed: true };
          })
        );

        const invoice = yield* findById(outcome.invoiceId).pipe(
          Effect.map(asReservationInvoice)
        );
        if (!invoice) {
          return yield* new AccountingRecordUnavailable({
            operation: "load",
            reference: { type: "paymentAttemptId", id: paymentAttemptId },
            message: "Issued invoice could not be loaded.",
          });
        }

        return { invoice, changed: outcome.changed };
      });

      const issueManual = Effect.fn("InvoiceRepository.issueManual")(function* (
        issueInput: ManualInvoiceIssueInput
      ) {
        const { issuedBy, ...rawInput } = issueInput;
        const input = yield* Schema.decodeUnknownEffect(
          manualInvoiceInputSchema,
          { onExcessProperty: "error" }
        )(rawInput).pipe(
          Effect.mapError(
            () =>
              new ManualInvoiceValidationError({
                message: "Manual invoice input is invalid.",
              })
          )
        );
        const normalized = yield* normalizeManualInvoiceInput(input);
        const existingInvoice = yield* findById(normalized.invoiceId);
        if (existingInvoice) {
          yield* validateManualInvoiceRetry({
            invoice: existingInvoice,
            normalized,
          });
          if (!isManualInvoiceDocument(existingInvoice.document)) {
            return yield* new ManualInvoiceConflictError({
              invoiceId: normalized.invoiceId,
              message: "Invoice id is already used by a reservation invoice.",
            });
          }
          return {
            invoice: {
              ...existingInvoice,
              workspaceReservationId: null,
              paymentAttemptId: null,
              document: existingInvoice.document,
            },
            changed: false,
          };
        }
        if (!isInvoiceCurrencyPayable(normalized.currency)) {
          return yield* new ManualInvoiceValidationError({
            message:
              "No receiving account is configured for the invoice currency.",
          });
        }

        const outcome = yield* transaction(
          Effect.gen(function* () {
            yield* WorkspaceLocks.manualInvoiceIssue(normalized.invoiceId);
            const [existing] = yield* db
              .select({ id: invoices.id })
              .from(invoices)
              .where(eq(invoices.id, normalized.invoiceId))
              .limit(1);
            if (existing) return { changed: false } as const;

            const reference = {
              type: "invoiceId",
              id: normalized.invoiceId,
            } satisfies AccountingRecordReference;
            const numbering = yield* allocateInvoiceNumber(reference);
            const document = makeManualInvoiceDocument({
              normalized,
              invoiceNumber: numbering.invoiceNumber,
              issuedAt: numbering.issuedAt,
            });
            yield* insertEncryptedInvoice({
              reference,
              source: {
                id: normalized.invoiceId,
                workspaceReservationId: null,
                paymentAttemptId: null,
                dotyposCustomerId: normalized.dotyposCustomerId,
              },
              numbering,
              document,
            });
            yield* db.insert(manualInvoiceActors).values({
              invoiceId: normalized.invoiceId,
              actorAccountId: issuedBy.accountId,
              actorAccountEmail: issuedBy.email,
            });
            return { changed: true } as const;
          })
        );

        const invoice = yield* findById(normalized.invoiceId);
        if (!invoice) {
          return yield* new AccountingRecordUnavailable({
            operation: "load",
            reference: { type: "invoiceId", id: normalized.invoiceId },
            message: "Issued invoice could not be loaded.",
          });
        }
        yield* validateManualInvoiceRetry({ invoice, normalized });
        if (!isManualInvoiceDocument(invoice.document)) {
          return yield* new ManualInvoiceConflictError({
            invoiceId: normalized.invoiceId,
            message: "Invoice id is already used by a reservation invoice.",
          });
        }
        return {
          invoice: {
            ...invoice,
            workspaceReservationId: null,
            paymentAttemptId: null,
            document: invoice.document,
          },
          changed: outcome.changed,
        };
      });

      const recordPayment = Effect.fn("InvoiceRepository.recordPayment")(
        function* ({
          actor,
          invoiceId,
          paidOn,
        }: Parameters<IInvoiceRepository["recordPayment"]>[0]) {
          const refuse = (code: InvoicePaymentError["code"], message: string) =>
            new InvoicePaymentError({ code, invoiceId, message });
          const today = yield* currentPlainDate(
            workspaceSiteConstants.location.timeZone
          );
          if (paidOn > today) {
            return yield* refuse(
              "payment_date_in_future",
              "The payment date can't be in the future."
            );
          }

          return yield* transaction(
            Effect.gen(function* () {
              yield* db
                .select({ id: invoices.id })
                .from(invoices)
                .where(eq(invoices.id, invoiceId))
                .for("no key update");
              const invoice = yield* findById(invoiceId);
              if (!invoice) {
                return yield* refuse(
                  "not_found",
                  "The invoice does not exist."
                );
              }
              if (invoice.cancellation) {
                return yield* refuse(
                  "cancelled",
                  "A cancelled invoice can't be marked as paid."
                );
              }
              const { document, recordedPayment } = invoice;
              if (recordedPayment?.paidOn === paidOn) {
                return {
                  payment: recordedPayment,
                  changed: false,
                } satisfies InvoicePaymentRecording;
              }

              return yield* Match.value(
                getInvoiceSettlement(
                  document,
                  recordedPayment,
                  invoice.partialCredits
                )
              ).pipe(
                Match.tagsExhaustive({
                  Paid: () =>
                    Effect.fail(
                      refuse("already_paid", "The invoice is already paid.")
                    ),
                  NothingDue: () =>
                    Effect.fail(
                      refuse(
                        "payment_not_requested",
                        "The invoice doesn't request a payment."
                      )
                    ),
                  PaymentRequested: () =>
                    db
                      .insert(invoicePayments)
                      .values({
                        invoiceId,
                        paidOn,
                        recordedAt: Temporal.Now.instant(),
                        actorAccountId: actor.administrator.accountId,
                        actorAccountEmail: actor.administrator.email,
                        source: actor.source,
                      })
                      .pipe(
                        Effect.as({
                          payment: { paidOn },
                          changed: true,
                        } satisfies InvoicePaymentRecording)
                      ),
                })
              );
            })
          );
        }
      );

      const getSuggestedVariableSymbol = Effect.fn(
        "InvoiceRepository.getSuggestedVariableSymbol"
      )(function* () {
        const issuedAt = Temporal.Now.instant();
        const numberingYear = getInvoiceNumberingYear(issuedAt);
        const [counter] = yield* db
          .select({ sequence: invoiceNumberCounters.lastSequence })
          .from(invoiceNumberCounters)
          .where(eq(invoiceNumberCounters.numberingYear, numberingYear))
          .limit(1);
        return getInvoiceVariableSymbol(
          formatInvoiceNumber({
            year: numberingYear,
            sequence: (counter?.sequence ?? 0) + 1,
          })
        );
      });

      return {
        ...reads,
        issue,
        issueEntryPack,
        issueManual,
        recordPayment,
        getSuggestedVariableSymbol,
      } satisfies IInvoiceRepository;
    })
  );
}

const isActivePaidAttempt = <
  Locked extends {
    readonly paymentAttemptState: string;
    readonly reservationPaymentState: string;
    readonly activePaymentAttemptId: string | null;
    readonly paidAt: Temporal.Instant | null;
  },
>(
  locked: Locked,
  paymentAttemptId: string
): locked is Locked & { readonly paidAt: Temporal.Instant } =>
  locked.paymentAttemptState === "paid" &&
  locked.reservationPaymentState === "paid" &&
  locked.activePaymentAttemptId === paymentAttemptId &&
  locked.paidAt !== null;

/** Issuance waits for a cancellation in progress and never follows one. */
export const isCancellingReservation = (locked: {
  readonly reservationState: string;
}) =>
  locked.reservationState === "cancelling" ||
  locked.reservationState === "cancelled";

const snapshotMatchesLockedReservation = (
  source: {
    readonly workspaceReservationId: string;
    readonly dotyposCustomerId: string;
    readonly dotyposReservationId: string;
  },
  locked: {
    readonly reservationId: string;
    readonly dotyposCustomerId: string;
    readonly dotyposReservationId: string | null;
  }
) =>
  source.workspaceReservationId === locked.reservationId &&
  source.dotyposCustomerId === locked.dotyposCustomerId &&
  source.dotyposReservationId === locked.dotyposReservationId;

const wrapInvoiceEligibilityError = (
  paymentAttemptId: string,
  message: string
) => new InvoiceEligibilityError({ paymentAttemptId, message });

const validateManualInvoiceRetry = Effect.fn(
  "InvoiceRepository.validateManualInvoiceRetry"
)(function* (input: {
  readonly invoice: Invoice;
  readonly normalized: NormalizedManualInvoiceInput;
}) {
  if (!isManualInvoiceDocument(input.invoice.document)) {
    return yield* new ManualInvoiceConflictError({
      invoiceId: input.normalized.invoiceId,
      message: "Invoice id is already used by a reservation invoice.",
    });
  }
  const expected = makeManualInvoiceDocument({
    normalized: input.normalized,
    invoiceNumber: input.invoice.invoiceNumber,
    issuedAt: input.invoice.issuedAt,
  });
  if (JSON.stringify(expected) !== JSON.stringify(input.invoice.document)) {
    return yield* new ManualInvoiceConflictError({
      invoiceId: input.normalized.invoiceId,
      message: "Invoice id was already used with different input.",
    });
  }
});
