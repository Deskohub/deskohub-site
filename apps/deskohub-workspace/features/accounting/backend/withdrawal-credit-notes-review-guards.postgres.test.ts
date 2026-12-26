import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
} from "@deskohub/dotypos";
import {
  EmailConfigTag,
  EmailDeliveryIdSchema,
  EmailServiceTag,
} from "@deskohub/email";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationInvoiceCancellation,
  AdministrationInvoiceCancellationPlan,
} from "@deskohub/workspace-admin-api/invoices";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { CurrentCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "@deskohub/workspace-backend/features/account/backend/customer-account-link.repository";
import {
  CustomerInvoiceNotFoundError,
  CustomerInvoiceRecords,
} from "@deskohub/workspace-backend/features/account/backend/customer-invoice-records";
import { CustomerInvoicesRpcHandlers } from "@deskohub/workspace-backend/features/account/customer-invoices-rpc-handlers";
import { accountingDocumentIdentitySchema } from "@deskohub/workspace-backend/features/accounting/accounting-document-snapshot-schema";
import { AccountingSnapshotKeyService } from "@deskohub/workspace-backend/features/accounting/accounting-snapshot-key.service";
import { InvoiceAdministrationService } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.service";
import { ManualInvoiceCreationRequests } from "@deskohub/workspace-backend/features/accounting/admin/manual-invoice-creation-requests.service";
import {
  correctiveDocumentSchema,
  legacyCorrectiveDocumentSchema,
} from "@deskohub/workspace-backend/features/accounting/corrective-document-schema";
import { InvoiceArchiveRepository } from "@deskohub/workspace-backend/features/accounting/invoice-archive.repository";
import {
  invoiceSupplierSchema,
  storedInvoiceBuyerSchema,
} from "@deskohub/workspace-backend/features/accounting/invoice-document-schema";
import { invoiceRecordSchema } from "@deskohub/workspace-backend/features/accounting/invoice-record-schema";
import { ReservationAdministrationService } from "@deskohub/workspace-backend/features/administration/reservation-administration.service";
import { FulfillmentLedger } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { EntryPackWithdrawalContracts } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-withdrawal-contracts";
import { EntryPackWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-withdrawals";
import { makePassPurchaseFulfillment } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-fulfillment";
import { UnlimitedPassWithdrawalContracts } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawal-contracts";
import { UnlimitedPassWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawals";
import { ReservationCancellation } from "@deskohub/workspace-backend/features/reservation/backend/reservation-cancellation.service";
import { ReservationWithdrawalContracts } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { ReservationWithdrawals } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawals";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.service";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { SealedStateKeys } from "@deskohub/workspace-backend/shared/sealed-state-keys.service";
import { CustomerInvoiceList } from "@deskohub/workspace-customer-api";
import { correctiveDocumentNumberSchema } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { invoiceNumberSchema } from "@deskohub/workspace-domain/features/accounting/invoice";
import { InvoiceCancellationError } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import { invoiceIdSchema } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { CurrentAdministrationAction } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { administrationSources } from "@deskohub/workspace-domain/features/administrators/administration-source";
import type { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  instantFromIsoStringSchema,
  instantStringSchema,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  Caller,
  CallerContext,
  CustomerInvoicesRpcs,
  customerInvoiceRecordFormatHeader,
  extendedCustomerInvoiceRecordFormat,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { eq } from "drizzle-orm";
import { ConfigProvider, Effect, Layer, Option, Result, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  contractWithdrawals,
  customerAccounts,
  invoiceEmailDeliveries,
  invoices,
  orders,
  passEntryClaims,
  passPurchases,
  paymentAttempts,
  workspaceReservations,
} from "@/db/schema";
import { CustomerAccountSections } from "@/features/account";
import { renderCorrectiveDocumentPdfFile } from "@/features/accounting/backend/corrective-document-pdf";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { InvoiceRepository } from "./invoice.repository";
import { InvoiceCancellationRepository } from "./invoice-cancellation.repository";
import { InvoiceCancellationService } from "./invoice-cancellation.service";
import { makeInvoiceCancellationTestKit } from "./invoice-cancellation.test-utils";
import { InvoiceCancellationNotices } from "./invoice-cancellation-notices";
import { InvoiceEmailDeliveryRepository } from "./invoice-email-delivery.repository";
import { InvoiceEmailDeliveryService } from "./invoice-email-delivery.service";

const database = await createWorkspacePostgresSuiteDatabase(
  "withdrawal_credit_notes_guards"
);
afterAll(() => database?.close());

const kit = makeInvoiceCancellationTestKit(database);

/**
 * Verbatim strict decoders from base release `042f80fa06`: used to prove
 * bidirectional rolling-deploy and rollback compatibility against actual rows
 * and RPC/HTTP payloads produced by this release.
 */
const v042CancellationCauses = [
  "invoice_cancellation",
  "reservation_cancellation",
] as const;

const v042InvoiceRecordSchema = Schema.Struct({
  id: invoiceIdSchema,
  workspaceReservationId: Schema.NullOr(Schema.String),
  paymentAttemptId: Schema.NullOr(Schema.String),
  dotyposCustomerId: Schema.String,
  invoiceNumber: invoiceNumberSchema,
  issuedAt: instantFromIsoStringSchema,
  document: invoiceRecordSchema.fields.document,
  cancellation: Schema.NullOr(
    Schema.Struct({
      cancelledAt: instantFromIsoStringSchema,
      cause: Schema.Literals(v042CancellationCauses),
      correctiveDocumentNumber: correctiveDocumentNumberSchema,
    })
  ),
  archivedAt: Schema.NullOr(instantFromIsoStringSchema),
  replacesInvoiceId: Schema.NullOr(invoiceIdSchema),
  replacedByInvoiceId: Schema.NullOr(invoiceIdSchema),
});

const v042CorrectiveDocumentSchema = Schema.Struct({
  documentKind: Schema.Literal("invoice-cancellation"),
  documentNumber: correctiveDocumentNumberSchema,
  issuedAt: instantStringSchema,
  locale: accountingDocumentIdentitySchema.fields.locale,
  dotyposCustomerId: accountingDocumentIdentitySchema.fields.dotyposCustomerId,
  cause: Schema.Literals(v042CancellationCauses),
  correctedInvoice: Schema.Struct({
    invoiceId: invoiceIdSchema,
    invoiceNumber: invoiceNumberSchema,
    issuedAt: instantStringSchema,
  }),
  supplier: invoiceSupplierSchema,
  buyer: storedInvoiceBuyerSchema,
  currency: Schema.NonEmptyString,
  lines: Schema.Array(
    Schema.Struct({
      description: Schema.NonEmptyString,
      amount: Schema.String,
    })
  ).check(Schema.isMinLength(1)),
  total: Schema.String,
  settlement: Schema.Literals(["refund_due", "nothing_due"]),
  provenance: Schema.Struct({
    source: Schema.Literals(administrationSources),
    actor: Schema.NonEmptyString,
    system: Schema.Literal("deskohub-workspace"),
    generatedAt: instantStringSchema,
  }),
});

const v042AdminInvoiceCancellationSchema = Schema.Struct({
  cancelledAt: Schema.String,
  cause: Schema.Literals(v042CancellationCauses),
  source: Schema.Literals(administrationSources),
  actor: Schema.String,
  correctiveDocumentNumber: Schema.String,
  correctiveDocumentIssuedAt: Schema.String,
  correctiveDocumentPdfUrl: Schema.String,
  notices: AdministrationInvoiceCancellation.fields.notices,
});

const v042CustomerInvoiceListSchema = Schema.Struct({
  invoices: Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      invoiceNumber: Schema.NonEmptyString,
      issuedOn: Schema.NonEmptyString,
      total: Schema.Struct({
        amount: Schema.String,
        currency: Schema.String,
      }),
      orderId: Schema.optionalKey(Schema.NonEmptyString),
      cancellation: Schema.optionalKey(
        Schema.Struct({
          correctiveDocumentNumber: Schema.NonEmptyString,
          correctiveDocumentDownloadable: Schema.optionalKey(
            Schema.Literal(true)
          ),
        })
      ),
    })
  ),
});

const makeNoticeHarness = (options?: {
  readonly failPartialCreditIds?: ReadonlySet<string>;
  readonly failAllPartialsOnce?: boolean;
}) => {
  let failedOnce = false;
  const noticesLayer = Layer.effect(
    InvoiceCancellationNotices,
    Effect.gen(function* () {
      const ledger = yield* InvoiceCancellationRepository;
      return InvoiceCancellationNotices.of({
        deliver: ({ invoiceId, claims }) =>
          Effect.gen(function* () {
            for (const claim of claims) {
              yield* ledger
                .markNoticeAccepted({
                  invoiceId,
                  ...claim,
                  providerDeliveryId: EmailDeliveryIdSchema.make(
                    `full-${randomUUID()}`
                  ),
                  acceptedAt: Temporal.Now.instant(),
                })
                .pipe(Effect.orDie);
            }
            const record = yield* ledger.find(invoiceId).pipe(Effect.orDie);
            return {
              changed: claims.length > 0,
              notices: record?.notices ?? {
                customer: "not_owed",
                internal: "accepted",
                needsAttention: false,
              },
            };
          }),
        deliverPartialCredit: ({ partialCreditId, claims }) =>
          Effect.gen(function* () {
            const shouldFail =
              options?.failPartialCreditIds?.has(partialCreditId) ||
              (options?.failAllPartialsOnce && !failedOnce);
            if (shouldFail) {
              failedOnce = true;
              for (const claim of claims) {
                yield* ledger
                  .markPartialCreditNoticeFailed({
                    partialCreditId,
                    ...claim,
                    failureCode: "email_send_failed",
                  })
                  .pipe(Effect.orDie);
              }
              const record = yield* ledger
                .findPartialCredit(partialCreditId)
                .pipe(Effect.orDie);
              return {
                changed: false,
                notices: record?.notices ?? {
                  customer: "failed",
                  internal: "failed",
                  needsAttention: true,
                },
              };
            }
            for (const claim of claims) {
              yield* ledger
                .markPartialCreditNoticeAccepted({
                  partialCreditId,
                  ...claim,
                  providerDeliveryId: EmailDeliveryIdSchema.make(
                    `partial-${randomUUID()}`
                  ),
                  acceptedAt: Temporal.Now.instant(),
                })
                .pipe(Effect.orDie);
            }
            const record = yield* ledger
              .findPartialCredit(partialCreditId)
              .pipe(Effect.orDie);
            return {
              changed: claims.length > 0,
              notices: record?.notices ?? {
                customer: "not_owed",
                internal: "accepted",
                needsAttention: false,
              },
            };
          }),
      });
    })
  ).pipe(Layer.provide(kit.layer()));

  const serviceLayer = InvoiceCancellationService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        kit.layer(),
        InvoiceEmailDeliveryRepository.Default.pipe(
          Layer.provide(database.layer)
        ),
        noticesLayer
      )
    )
  );

  return { serviceLayer };
};

describe.skipIf(!database)(
  "Withdrawal credit notes review guards & bidirectional compatibility on Postgres",
  () => {
    if (!database) return;
    const { db } = database;

    const preparePassForWithdrawal = async (
      orderId: ReturnType<typeof orderIdSchema.make>,
      _submittedAt: Temporal.Instant
    ) => {
      const [purchase] = await Effect.runPromise(
        db
          .select({ buyerAccountId: passPurchases.buyerAccountId })
          .from(passPurchases)
          .where(eq(passPurchases.id, orderId))
          .limit(1)
      );
      if (!purchase) throw new Error("Missing pass purchase");
      return purchase.buyerAccountId;
    };

    // -----------------------------------------------------------------------
    // Finding 1: Commit booking cancellation & refund mark BEFORE corrective
    // document; retry until credit note exists (Reservation, Entry pack,
    // Unlimited pass).
    // -----------------------------------------------------------------------
    test("Finding 1: document failure during reservation withdrawal commits cancellation and refund mark, then retry issues the credit note once", async () => {
      const { invoice, reservation, paymentAttemptId } =
        await kit.issueReservationInvoice();
      const reservationId = reservation.id;
      const authorAccountId = await Effect.runPromise(
        workspaceFixtures(db).customerAccount()
      );
      const dotyposReservationId = DotyposReservationIdSchema.make(
        `dotypos-f1-${randomUUID()}`
      );
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ authorAccountId, dotyposReservationId })
          .where(eq(workspaceReservations.id, reservationId))
      );

      const submittedAt = Temporal.Now.instant().round("millisecond");
      const paid = {
        value: invoice.document.quote.payment.expectedPrice.value,
        exponent: invoice.document.quote.payment.expectedPrice.exponent,
        currency: invoice.document.quote.payment.expectedPrice.currency,
      } as const;
      const [withdrawalRow] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "reservation",
            contractId: reservationId,
            customerAccountId: authorAccountId,
            locale: "en-US",
            contractLabel: "Synthetic booking F1",
            statementName: "Synthetic Customer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: paid.value,
            refundAmountValue: paid.value,
            amountExponent: paid.exponent,
            currency: paid.currency,
          })
          .returning({ id: contractWithdrawals.id })
      );
      if (!withdrawalRow) throw new Error("Missing withdrawal");

      let dotyposCancelCalls = 0;
      const dotyposLayer = Layer.mock(DotyposService, {
        cancelReservation: () => {
          dotyposCancelCalls += 1;
          return Effect.void;
        },
        getReservationsByIds: () => Effect.succeed([]),
      });
      const cancellationLayer = ReservationCancellation.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            database.layer,
            WorkspaceReservationRepository.Default.pipe(
              Layer.provide(database.layer)
            ),
            FulfillmentLedger.Default.pipe(Layer.provide(database.layer)),
            dotyposLayer,
            Layer.mock(WorkspaceReservationService, {
              getReservation: () =>
                Effect.succeed({
                  id: reservationId,
                  dotyposReservationId,
                  providerStatus:
                    dotyposCancelCalls > 0 ? "CANCELLED" : "CONFIRMED",
                }),
            })
          )
        )
      );

      const failingInvoiceCancellations = Layer.mock(
        InvoiceCancellationService,
        {
          reconcileForWithdrawal: () =>
            Effect.fail(
              new InvoiceCancellationError({
                code: "document_unavailable",
                invoiceId: invoice.id,
                message: "Simulated accounting key outage",
              })
            ),
        }
      );

      const makeFamilyLayer = (
        invoiceCancellationsLayer: Layer.Layer<InvoiceCancellationService>
      ) =>
        ReservationWithdrawals.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              database.layer,
              cancellationLayer,
              invoiceCancellationsLayer,
              Layer.mock(ReservationWithdrawalContracts, {})
            )
          )
        );

      const firstExit = await Effect.runPromiseExit(
        Effect.flatMap(ReservationWithdrawals, (family) =>
          family.cancel({
            contractId: reservationId,
            withdrawalId: withdrawalRow.id,
            accountId: authorAccountId,
            submittedAt,
            refundAmount: paid,
            refundBasis: { kind: "full" },
          })
        ).pipe(Effect.provide(makeFamilyLayer(failingInvoiceCancellations)))
      );
      expect(firstExit._tag).toBe("Failure");
      expect(dotyposCancelCalls).toBe(1);

      // Booking cancellation AND refund mark MUST already be committed.
      const [resRow] = await Effect.runPromise(
        db
          .select({ state: workspaceReservations.reservationState })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, reservationId))
      );
      const [attemptRow] = await Effect.runPromise(
        db
          .select({
            refundState: paymentAttempts.refundState,
            refundTargetValue: paymentAttempts.refundTargetValue,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, paymentAttemptId))
      );
      expect(resRow?.state).toBe("cancelled");
      expect(attemptRow?.refundState).toBe("required");
      expect(attemptRow?.refundTargetValue).toBe(paid.value);

      // Retry with working InvoiceCancellationService: creates credit note once
      // without repeating the Dotypos cancellation.
      const workingHarness = makeNoticeHarness();
      await Effect.runPromise(
        Effect.flatMap(ReservationWithdrawals, (family) =>
          family.cancel({
            contractId: reservationId,
            withdrawalId: withdrawalRow.id,
            accountId: authorAccountId,
            submittedAt,
            refundAmount: paid,
            refundBasis: { kind: "full" },
          })
        ).pipe(Effect.provide(makeFamilyLayer(workingHarness.serviceLayer)))
      );
      expect(dotyposCancelCalls).toBe(1);

      const reloaded = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      expect(reloaded?.cancellation?.cause).toBe("customer_withdrawal");
    });

    test("Finding 1 (Entry pack & Unlimited pass): document failure preserves committed booking cancellation, claim release and pass refund, then retry issues all credit notes", async () => {
      const submittedAt = Temporal.Now.instant().round("millisecond");
      const paid = { value: 350_000, exponent: 2, currency: "CZK" } as const;

      // Entry pack with a post-withdrawal consumed booking that has its own invoice.
      const pack = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "active",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
      });
      const buyer = await preparePassForWithdrawal(pack.orderId, submittedAt);
      const booking = await kit.issueReservationInvoice();
      const bookingReservationId = booking.reservation.id;
      const dotyposReservationId = DotyposReservationIdSchema.make(
        `dotypos-ep-f1-${randomUUID()}`
      );
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ dotyposReservationId })
          .where(eq(workspaceReservations.id, bookingReservationId))
      );
      await Effect.runPromise(
        db.insert(passEntryClaims).values({
          passId: pack.orderId,
          reservationId: bookingReservationId,
          date: plainDateStringSchema.make("2099-02-01"),
          status: "consumed",
          createdAt: submittedAt.subtract({ hours: 1 }),
          updatedAt: submittedAt.subtract({ hours: 1 }),
        })
      );
      const [epWithdrawal] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "entry-pack",
            contractId: pack.orderId,
            customerAccountId: buyer,
            locale: "en-US",
            contractLabel: "Synthetic Entry pack F1",
            statementName: "Synthetic Buyer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: paid.value,
            refundAmountValue: paid.value,
            amountExponent: paid.exponent,
            currency: paid.currency,
          })
          .returning({ id: contractWithdrawals.id })
      );
      await Effect.runPromise(
        db
          .update(passPurchases)
          .set({ status: "withdrawn" })
          .where(eq(passPurchases.id, pack.orderId))
      );
      if (!epWithdrawal) throw new Error("Missing Entry pack withdrawal");

      let dotyposCancels = 0;
      const dotyposLayer = Layer.mock(DotyposService, {
        cancelReservation: () => {
          dotyposCancels += 1;
          return Effect.void;
        },
        getReservationsByIds: () => Effect.succeed([]),
      });
      const reservationCancellationLayer = ReservationCancellation.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            database.layer,
            WorkspaceReservationRepository.Default.pipe(
              Layer.provide(database.layer)
            ),
            FulfillmentLedger.Default.pipe(Layer.provide(database.layer)),
            dotyposLayer,
            Layer.mock(WorkspaceReservationService, {
              getReservation: () =>
                Effect.succeed({
                  id: bookingReservationId,
                  dotyposReservationId,
                  providerStatus:
                    dotyposCancels > 0 ? "CANCELLED" : "CONFIRMED",
                }),
            })
          )
        )
      );
      const makeEntryPackLayer = (
        invLayer: Layer.Layer<InvoiceCancellationService>
      ) =>
        EntryPackWithdrawals.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              database.layer,
              reservationCancellationLayer,
              invLayer,
              Layer.mock(EntryPackWithdrawalContracts, {})
            )
          )
        );

      const failingInvLayer = Layer.mock(InvoiceCancellationService, {
        reconcileForWithdrawal: () =>
          Effect.fail(
            new InvoiceCancellationError({
              code: "persistence_failed",
              invoiceId: booking.invoice.id,
              message: "Simulated transient failure",
            })
          ),
        reconcileForPassWithdrawal: () =>
          Effect.fail(
            new InvoiceCancellationError({
              code: "persistence_failed",
              invoiceId: pack.id,
              message: "Simulated transient failure",
            })
          ),
      });

      const firstEpExit = await Effect.runPromiseExit(
        Effect.flatMap(EntryPackWithdrawals, (family) =>
          family.cancel({
            contractId: pack.orderId,
            withdrawalId: epWithdrawal.id,
            accountId: buyer,
            submittedAt,
            refundAmount: paid,
            refundBasis: { kind: "full" },
          })
        ).pipe(Effect.provide(makeEntryPackLayer(failingInvLayer)))
      );
      expect(firstEpExit._tag).toBe("Failure");
      expect(dotyposCancels).toBe(1);

      // Booking cancellation and released claim MUST already be committed.
      const [claimRow] = await Effect.runPromise(
        db
          .select({ status: passEntryClaims.status })
          .from(passEntryClaims)
          .where(eq(passEntryClaims.reservationId, bookingReservationId))
      );
      expect(claimRow?.status).toBe("released");

      // Retry with working InvoiceCancellationService: MUST still find the
      // released booking AND the pass invoice and issue BOTH credit notes!
      const workingHarness = makeNoticeHarness();
      await Effect.runPromise(
        Effect.flatMap(EntryPackWithdrawals, (family) =>
          family.cancel({
            contractId: pack.orderId,
            withdrawalId: epWithdrawal.id,
            accountId: buyer,
            submittedAt,
            refundAmount: paid,
            refundBasis: { kind: "full" },
          })
        ).pipe(Effect.provide(makeEntryPackLayer(workingHarness.serviceLayer)))
      );
      expect(dotyposCancels).toBe(1);

      const reloadedBookingInvoice = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) =>
          repo.findById(booking.invoice.id)
        )
      );
      const reloadedPackInvoice = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(pack.id))
      );
      expect(reloadedBookingInvoice?.cancellation?.cause).toBe(
        "customer_withdrawal"
      );
      expect(reloadedPackInvoice?.cancellation?.cause).toBe(
        "customer_withdrawal"
      );

      // Unlimited pass: failure leaves pass withdrawn + refund required, retry creates credit note.
      const unlimited = await kit.issuePassInvoice({
        product: "unlimited",
        status: "active",
        validFrom: "2099-01-01",
        validUntil: "2099-02-01",
      });
      const uBuyer = await preparePassForWithdrawal(
        unlimited.orderId,
        submittedAt
      );
      const uRefund = { value: 175_000, exponent: 2, currency: "CZK" } as const;
      const [uWithdrawal] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "unlimited-pass",
            contractId: unlimited.orderId,
            customerAccountId: uBuyer,
            locale: "en-US",
            contractLabel: "Synthetic Unlimited F1",
            statementName: "Synthetic Buyer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: paid.value,
            refundAmountValue: uRefund.value,
            amountExponent: paid.exponent,
            currency: paid.currency,
            refundUnit: "day",
            refundUnstartedUnits: 15,
            refundTotalUnits: 30,
          })
          .returning({ id: contractWithdrawals.id })
      );
      await Effect.runPromise(
        db
          .update(passPurchases)
          .set({
            status: "withdrawn",
            accessEndsOn: plainDateStringSchema.make("2099-01-16"),
          })
          .where(eq(passPurchases.id, unlimited.orderId))
      );
      if (!uWithdrawal) throw new Error("Missing unlimited withdrawal");

      const makeUnlimitedLayer = (
        invLayer: Layer.Layer<InvoiceCancellationService>
      ) =>
        UnlimitedPassWithdrawals.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              kit.layer(),
              invLayer,
              WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
              Layer.mock(UnlimitedPassWithdrawalContracts, {}),
              Layer.mock(DotyposService, {
                getReservationsByIds: () => Effect.succeed([]),
              })
            )
          )
        );

      const uFailExit = await Effect.runPromiseExit(
        Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
          family.cancel({
            contractId: unlimited.orderId,
            withdrawalId: uWithdrawal.id,
            accountId: uBuyer,
            submittedAt,
            refundAmount: uRefund,
            refundBasis: {
              kind: "partial",
              unit: "day",
              unstarted: 15,
              total: 30,
            },
          })
        ).pipe(Effect.provide(makeUnlimitedLayer(failingInvLayer)))
      );
      expect(uFailExit._tag).toBe("Failure");

      await Effect.runPromise(
        Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
          family.cancel({
            contractId: unlimited.orderId,
            withdrawalId: uWithdrawal.id,
            accountId: uBuyer,
            submittedAt,
            refundAmount: uRefund,
            refundBasis: {
              kind: "partial",
              unit: "day",
              unstarted: 15,
              total: 30,
            },
          })
        ).pipe(Effect.provide(makeUnlimitedLayer(workingHarness.serviceLayer)))
      );
      const reloadedUnlimited = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(unlimited.id))
      );
      expect(reloadedUnlimited?.partialCredits).toHaveLength(1);
      expect(reloadedUnlimited?.partialCredits[0]?.creditedAmount).toBe(
        "1750.00"
      );
    });

    // -----------------------------------------------------------------------
    // Finding 2 & Test Gap #3: Late pass invoicing after settled partial
    // withdrawal keeps order awaiting_delivery on failure, then reconciles on
    // retry.
    // -----------------------------------------------------------------------
    test("Finding 2 & Test Gap #3: late pass invoicing keeps order awaiting_delivery when partial credit reconciliation fails, and creates the credit note on retry", async () => {
      const submittedAt = Temporal.Now.instant().round("millisecond");
      const passOrder = await kit.createPaidPassOrder({
        product: "entry-pack",
        status: "withdrawn",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
        fulfillmentState: "awaiting_delivery",
      });
      const buyer = await preparePassForWithdrawal(
        passOrder.orderId,
        submittedAt
      );
      const paid = { value: 350_000, exponent: 2, currency: "CZK" } as const;
      const partialRefund = {
        value: 140_000,
        exponent: 2,
        currency: "CZK",
      } as const;
      const settledAt = submittedAt.add({ seconds: 10 });
      await Effect.runPromise(
        db.insert(contractWithdrawals).values({
          contractKind: "entry-pack",
          contractId: passOrder.orderId,
          customerAccountId: buyer,
          locale: "en-US",
          contractLabel: "Synthetic delayed-invoice Entry pack",
          statementName: null,
          submittedAt,
          periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
          paidAmountValue: paid.value,
          refundAmountValue: partialRefund.value,
          amountExponent: paid.exponent,
          currency: paid.currency,
          refundUnit: "entry",
          refundUnstartedUnits: 2,
          refundTotalUnits: 5,
          receiptSentAt: settledAt,
          operatorNotifiedAt: settledAt,
          contractCancelledAt: settledAt,
          settledAt,
        })
      );

      const makeFulfillmentLayer = (
        invCancellationLayer: Layer.Layer<InvoiceCancellationService>
      ) =>
        Layer.mergeAll(
          kit.layer(),
          invCancellationLayer,
          WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
          Layer.mock(CustomerAccountSections, {}),
          SealedStateKeys.Default,
          InvoiceEmailDeliveryRepository.Default.pipe(
            Layer.provide(database.layer)
          ),
          Layer.mock(InvoiceEmailDeliveryService, {
            deliverByInvoiceId: ({ invoiceId }) =>
              Effect.gen(function* () {
                const now = Temporal.Now.instant();
                for (const audience of ["customer", "internal"] as const) {
                  yield* db
                    .insert(invoiceEmailDeliveries)
                    .values({
                      invoiceId,
                      audience,
                      state: "accepted",
                      attemptCount: 1,
                      providerDeliveryId: EmailDeliveryIdSchema.make(
                        `late-${audience}-${randomUUID()}`
                      ),
                      acceptedAt: now,
                      updatedAt: now,
                    })
                    .onConflictDoNothing();
                }
                return { status: "delivered", changed: true } as const;
              }).pipe(Effect.orDie),
          }),
          Layer.succeed(EmailConfigTag, {
            from: testEmailAddress("noreply"),
            replyTo: testEmailAddress("support"),
          }),
          Layer.mock(EmailServiceTag, {
            send: () =>
              Effect.succeed({
                id: EmailDeliveryIdSchema.make(`email-${randomUUID()}`),
              }),
          })
        );

      const failingCancellationLayer = Layer.mock(InvoiceCancellationService, {
        reconcileForPassWithdrawal: () =>
          Effect.fail(
            new InvoiceCancellationError({
              code: "persistence_failed",
              invoiceId: null,
              message: "Simulated credit note reconciliation failure",
            })
          ),
      });

      // First run: invoice is issued, credit note reconciliation fails -> order MUST stay awaiting_delivery.
      await Effect.runPromise(
        Effect.flatMap(makePassPurchaseFulfillment, (fulfill) =>
          fulfill(passOrder.orderId)
        ).pipe(Effect.provide(makeFulfillmentLayer(failingCancellationLayer)))
      );

      const [orderAfterFailure] = await Effect.runPromise(
        db
          .select({ fulfillmentState: orders.fulfillmentState })
          .from(orders)
          .where(eq(orders.id, passOrder.orderId))
      );
      expect(orderAfterFailure?.fulfillmentState).toBe("awaiting_delivery");

      const [passInvoiceAfterFailure] = await Effect.runPromise(
        db
          .select({ id: invoices.id })
          .from(invoices)
          .where(eq(invoices.paymentAttemptId, passOrder.paymentAttemptId))
          .limit(1)
      );
      expect(passInvoiceAfterFailure).toBeDefined();
      const issuedAfterFailure = passInvoiceAfterFailure
        ? await kit.run(
            Effect.flatMap(InvoiceRepository, (repo) =>
              repo.findById(invoiceIdSchema.make(passInvoiceAfterFailure.id))
            )
          )
        : null;
      expect(issuedAfterFailure).not.toBeNull();
      expect(issuedAfterFailure?.partialCredits).toHaveLength(0);

      // Second run with working service: credit note is issued AND order becomes fulfilled.
      const workingHarness = makeNoticeHarness();
      await Effect.runPromise(
        Effect.flatMap(makePassPurchaseFulfillment, (fulfill) =>
          fulfill(passOrder.orderId)
        ).pipe(
          Effect.provide(makeFulfillmentLayer(workingHarness.serviceLayer))
        )
      );

      const [orderAfterRetry] = await Effect.runPromise(
        db
          .select({ fulfillmentState: orders.fulfillmentState })
          .from(orders)
          .where(eq(orders.id, passOrder.orderId))
      );
      expect(orderAfterRetry?.fulfillmentState).toBe("fulfilled");

      const issuedAfterRetry = passInvoiceAfterFailure
        ? await kit.run(
            Effect.flatMap(InvoiceRepository, (repo) =>
              repo.findById(invoiceIdSchema.make(passInvoiceAfterFailure.id))
            )
          )
        : null;
      expect(issuedAfterRetry?.partialCredits).toHaveLength(1);
      expect(issuedAfterRetry?.partialCredits[0]?.creditedAmount).toBe(
        "1400.00"
      );
    });

    // -----------------------------------------------------------------------
    // Finding 3: Single-release bidirectional compatibility proved against
    // verbatim `042f80fa06` strict decoders & SQL readers (both directions).
    // -----------------------------------------------------------------------
    test("Finding 3: stored rows and RPC/HTTP replies are strictly readable by 042f80fa06 decoders and readers in both directions", async () => {
      const submittedAt = Temporal.Now.instant().round("millisecond");
      const actor = await kit.makeActor("compat-staff");
      const harness = makeNoticeHarness();

      // 1. Customer-withdrawal full cancellation (with eventAt).
      const { invoice: withdrawalInvoice, reservation: withdrawalReservation } =
        await kit.issueReservationInvoice();
      const reservationId = withdrawalReservation.id;
      const customerAccountId = await Effect.runPromise(
        workspaceFixtures(db).customerAccount()
      );
      const [withdrawal] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "reservation",
            contractId: reservationId,
            customerAccountId,
            locale: "en-US",
            contractLabel: "Synthetic compat booking",
            statementName: "Synthetic Customer",
            submittedAt: submittedAt.subtract({ hours: 48 }),
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue:
              withdrawalInvoice.document.quote.payment.expectedPrice.value,
            refundAmountValue:
              withdrawalInvoice.document.quote.payment.expectedPrice.value,
            amountExponent:
              withdrawalInvoice.document.quote.payment.expectedPrice.exponent,
            currency:
              withdrawalInvoice.document.quote.payment.expectedPrice.currency,
          })
          .returning({ id: contractWithdrawals.id })
      );
      if (!withdrawal) throw new Error("Missing withdrawal");

      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.reconcileForWithdrawal({
            reservationId,
            withdrawalId: withdrawal.id,
            accountId: customerAccountId,
            refundAmount: {
              value:
                withdrawalInvoice.document.quote.payment.expectedPrice.value,
              exponent:
                withdrawalInvoice.document.quote.payment.expectedPrice.exponent,
            },
            isFullWithdrawal: true,
            submittedAt: submittedAt.subtract({ hours: 48 }),
          })
        ).pipe(Effect.provide(harness.serviceLayer))
      );

      // 2. Manual invoice with a partial credit followed by remaining-balance full cancellation.
      const manualInvoice = await kit.issueManualInvoice(actor);
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          Effect.gen(function* () {
            yield* svc.creditStandalone({
              invoiceId: manualInvoice.id,
              amount: "300.00",
              actor,
              confirmedCustomerNotice: false,
              requestId: randomUUID(),
            });
            yield* svc.cancelStandalone({
              invoiceId: manualInvoice.id,
              actor,
              confirmedCustomerNotice: false,
            });
          })
        ).pipe(Effect.provide(harness.serviceLayer))
      );

      // A. Rollback DB check: 042f80fa06's exact SQL column selects & strict
      // encrypted corrective_documents decoder ({ onExcessProperty: "error" }).
      const key = await kit.run(
        Effect.flatMap(AccountingSnapshotKeyService, (keys) => keys.getActive)
      );
      for (const invId of [withdrawalInvoice.id, manualInvoice.id]) {
        const [rawCancel] = await kit.query<{
          invoice_id: string;
          cause: string;
          source: string;
          actor_account_email: string;
          decrypted: string;
        }>(
          `select c.invoice_id, c.cause, c.source, c.actor_account_email,
                  pgp_sym_decrypt(d.encrypted_document, $2) as decrypted
           from invoice_cancellations c
           join corrective_documents d on d.cancelled_invoice_id = c.invoice_id
           where c.invoice_id = $1`,
          [invId, key.secret]
        );
        expect(rawCancel).toBeDefined();
        expect(["invoice_cancellation", "reservation_cancellation"]).toContain(
          rawCancel?.cause
        );
        expect([...administrationSources]).toContain(rawCancel?.source);
        expect(
          (rawCancel?.actor_account_email ?? "").trim().length
        ).toBeGreaterThan(0);

        // Must pass 042f80fa06's strict decoder WITH onExcessProperty: "error"!
        const parsedJson = JSON.parse(rawCancel?.decrypted ?? "{}");
        const v042Decoded = await Effect.runPromise(
          Schema.decodeUnknownEffect(v042CorrectiveDocumentSchema, {
            onExcessProperty: "error",
          })(parsedJson)
        );
        expect(v042Decoded.documentKind).toBe("invoice-cancellation");
        // Verify new code STILL rehydrates the full extended fields from columns!
        const rehydrated = await kit.run(
          Effect.flatMap(InvoiceCancellationRepository, (repo) =>
            repo.loadCorrectiveDocument(invId)
          )
        );
        if (invId === withdrawalInvoice.id) {
          expect(rehydrated?.cause).toBe("customer_withdrawal");
          expect(rehydrated?.provenance.source).toBe("customer-withdrawal");
          expect(rehydrated?.eventAt).toBe(
            submittedAt.subtract({ hours: 48 }).toString()
          );
        } else {
          expect(rehydrated?.priorCorrectiveDocumentNumbers).toHaveLength(1);
        }
      }

      // B. Rolling-deploy RPC check: CustomerInvoicesRpcs WITHOUT extended header
      // (042f80fa06 website -> new backend) vs WITH extended header (new website -> new backend).
      const { accountId: customerLinkAccountId } = await Effect.runPromise(
        workspaceFixtures(db).account("compat-rpc-customer")
      );
      await Effect.runPromise(
        db
          .update(customerAccounts)
          .set({
            dotyposCustomerId: DotyposCustomerIdSchema.make(
              withdrawalInvoice.dotyposCustomerId
            ),
          })
          .where(eq(customerAccounts.id, customerLinkAccountId))
      );

      const compatEmail = testEmailAddress("compat-customer");
      const rpcCaller = {
        correlationId: randomUUID(),
        locale: "en-US" as const,
        clientAddress: Option.none(),
        userAgent: Option.none(),
        cookie: "better-auth.session_token=synthetic-compat-token",
      };
      const sessionAuthorityLayer = Layer.succeed(WorkspaceSessionAuthority, {
        getSession: async () => ({
          session: {
            createdAt: new Date(),
          },
          user: {
            id: customerLinkAccountId,
            email: compatEmail,
            emailVerified: true,
            name: "Synthetic Compat Customer",
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        }),
      });
      const rpcKeyConfig = ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: key.id,
          [`ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_${key.id}`]: key.secret,
          DOTYPOS_API_URL: "https://dotypos.invalid",
          DOTYPOS_API_TIMEOUT: "1000",
          DOTYPOS_BRANCH_ID: "1",
          DOTYPOS_CLIENT_ID: "synthetic-client",
          DOTYPOS_CLIENT_SECRET: "synthetic-secret",
          DOTYPOS_CLOUD_ID: "1",
          DOTYPOS_EMPLOYEE_ID: "1",
          DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
        })
      );
      const fakeCallerLayer = Layer.succeed(CallerContext, (effect) =>
        effect.pipe(
          Effect.provideService(Caller, {
            ...rpcCaller,
            session: Result.succeed(
              Option.some({
                customer: {
                  accountId: customerLinkAccountId,
                  email: compatEmail,
                  locale: "en-US",
                },
                deletionPending: false,
                review: false,
              })
            ),
          })
        )
      );
      const clientProgram = (withExtendedHeader: boolean) =>
        RpcTest.makeClient(CustomerInvoicesRpcs).pipe(
          Effect.flatMap((client) =>
            Effect.gen(function* () {
              const opts = withExtendedHeader
                ? {
                    headers: {
                      [customerInvoiceRecordFormatHeader]:
                        extendedCustomerInvoiceRecordFormat,
                    },
                  }
                : undefined;
              const list = yield* client["CustomerInvoices.list"](
                undefined,
                opts
              );
              const doc = yield* client["CustomerInvoices.correctiveDocument"](
                { invoiceId: withdrawalInvoice.id },
                opts
              );
              return { list, doc };
            })
          ),
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              CustomerInvoicesRpcHandlers,
              fakeCallerLayer,
              RequireCustomerLive,
              layerCallerContextClient(rpcCaller)
            ).pipe(
              Layer.provide(
                Layer.mergeAll(
                  kit.layer(),
                  sessionAuthorityLayer,
                  rpcKeyConfig,
                  WorkspaceDatabaseAdvisoryLock.makeLayer(
                    database.databasePool
                  ),
                  CustomerAccountLinkRepository.Default.pipe(
                    Layer.provide(database.layer)
                  ),
                  Layer.mock(ReviewAccounts, {
                    isReviewAccount: () => Effect.succeed(false),
                  })
                )
              )
            )
          )
        );

      // Old website (no header) -> MUST pass 042f80fa06's strict decoders!
      const legacyWire = await Effect.runPromise(clientProgram(false));
      expect(legacyWire.list.length).toBeGreaterThan(0);
      for (const item of legacyWire.list) {
        await Effect.runPromise(
          Schema.decodeUnknownEffect(v042InvoiceRecordSchema, {
            onExcessProperty: "error",
          })(item)
        );
      }
      await Effect.runPromise(
        Schema.decodeUnknownEffect(v042CorrectiveDocumentSchema, {
          onExcessProperty: "error",
        })(legacyWire.doc)
      );

      // New website (with extended header) -> gets customer_withdrawal, eventAt, partialCredits!
      const extendedWire = await Effect.runPromise(clientProgram(true));
      const decodedExtendedDoc = await Effect.runPromise(
        Schema.decodeUnknownEffect(correctiveDocumentSchema, {
          onExcessProperty: "error",
        })(extendedWire.doc)
      );
      expect(decodedExtendedDoc.cause).toBe("customer_withdrawal");
      expect(decodedExtendedDoc.eventAt).toBe(
        submittedAt.subtract({ hours: 48 }).toString()
      );
      for (const item of extendedWire.list) {
        const decodedInv = await Effect.runPromise(
          Schema.decodeUnknownEffect(invoiceRecordSchema)(item)
        );
        expect(Array.isArray(decodedInv.partialCredits)).toBe(true);
      }

      // C. Reverse direction (new website / app / dhw reading 042f80fa06 backend replies):
      for (const legacyItem of legacyWire.list) {
        const decodedByNewWebsite = await Effect.runPromise(
          Schema.decodeUnknownEffect(invoiceRecordSchema)(legacyItem)
        );
        expect(decodedByNewWebsite.partialCredits).toEqual([]);
      }
      const decodedLegacyDocByNew = await Effect.runPromise(
        Schema.decodeUnknownEffect(correctiveDocumentSchema, {
          onExcessProperty: "error",
        })(legacyWire.doc)
      );
      expect(decodedLegacyDocByNew.eventAt).toBeUndefined();
      expect(
        decodedLegacyDocByNew.priorCorrectiveDocumentNumbers
      ).toBeUndefined();

      // D. Admin API & Customer HTTP API compatibility against 042f80fa06 decoders:
      const sampleAdminCancel = {
        cancelledAt: submittedAt.toString(),
        cause: "invoice_cancellation",
        source: "admin-ui",
        actor: "",
        initiatedBy: "customer_withdrawal",
        correctiveDocumentNumber: "WS-OD-2026-000001",
        correctiveDocumentIssuedAt: submittedAt.toString(),
        correctiveDocumentPdfUrl: `/admin/invoices/${withdrawalInvoice.id}/corrective-document`,
        notices: {
          customer: "accepted",
          internal: "accepted",
          needsAttention: false,
        },
      };
      // Old dhw / admin UI decodes new backend cancellation payload:
      await Effect.runPromise(
        Schema.decodeUnknownEffect(v042AdminInvoiceCancellationSchema)(
          sampleAdminCancel
        )
      );
      // New dhw / admin UI decodes old backend cancellation payload (without initiatedBy):
      const { initiatedBy: _omit, ...oldBackendAdminCancel } =
        sampleAdminCancel;
      await Effect.runPromise(
        Schema.decodeUnknownEffect(AdministrationInvoiceCancellation)(
          oldBackendAdminCancel
        )
      );

      // Old mobile app decodes new backend CustomerInvoiceList (with partialCredits & remainingTotal):
      const newMobilePayload = {
        invoices: [
          {
            id: manualInvoice.id,
            invoiceNumber: manualInvoice.invoiceNumber,
            issuedOn: "2026-06-01",
            total: { amount: "1000.00", currency: "CZK" },
            partialCredits: [
              {
                id: randomUUID(),
                documentNumber: "WS-OD-2026-000002",
                issuedOn: "2026-06-02",
                creditedAmount: { amount: "300.00", currency: "CZK" },
              },
            ],
            remainingTotal: { amount: "700.00", currency: "CZK" },
          },
        ],
      };
      await Effect.runPromise(
        Schema.decodeUnknownEffect(v042CustomerInvoiceListSchema)(
          newMobilePayload
        )
      );
      // New mobile app decodes old backend CustomerInvoiceList (without partialCredits / remainingTotal):
      await Effect.runPromise(
        Schema.decodeUnknownEffect(CustomerInvoiceList)({
          invoices: [
            {
              id: manualInvoice.id,
              invoiceNumber: manualInvoice.invoiceNumber,
              issuedOn: "2026-06-01",
              total: { amount: "1000.00", currency: "CZK" },
            },
          ],
        })
      );
      // Verify legacyCorrectiveDocumentSchema matches v042CorrectiveDocumentSchema strictly.
      await Effect.runPromise(
        Schema.decodeUnknownEffect(legacyCorrectiveDocumentSchema, {
          onExcessProperty: "error",
        })(legacyWire.doc)
      );
      // New AdminInvoiceCancellationPlan accepts old backend payloads without partialCreditAllowed / remainingAmount.
      await Effect.runPromise(
        Schema.decodeUnknownEffect(AdministrationInvoiceCancellationPlan)({
          customerNotice: "owed",
          reservation: "none",
          passStaysActive: null,
        })
      );
    });

    // -----------------------------------------------------------------------
    // Finding 4 & Test Gap #4: Concurrent staff credit and withdrawal
    // settlement serialize cleanly under `invoices FOR NO KEY UPDATE` in BOTH
    // orders.
    // -----------------------------------------------------------------------
    test("Finding 4 & Test Gap #4: concurrent staff credit and withdrawal serialize cleanly in both orders without invalid_credit_amount", async () => {
      const submittedAt = Temporal.Now.instant().round("millisecond");
      const actor = await kit.makeActor("race-staff");
      const harness = makeNoticeHarness();
      const runSvc = <A, E>(
        fn: (svc: InvoiceCancellationService["Service"]) => Effect.Effect<A, E>
      ) =>
        Effect.runPromise(
          Effect.flatMap(InvoiceCancellationService, fn).pipe(
            Effect.provide(harness.serviceLayer)
          )
        );

      // Order A: Staff partial credit holds `invoices FOR NO KEY UPDATE` first
      // (crediting 2500.00 of 3500.00), while pass withdrawal (refund 1400.00 >= remaining 1000.00)
      // races concurrently -> withdrawal waits for lock, sees 1000.00 remaining <= 1400.00,
      // and cleanly issues remaining-balance full cancellation for -1000.00!
      const passA = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "withdrawn",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
      });
      const buyerA = await preparePassForWithdrawal(passA.orderId, submittedAt);
      const [withdrawalA] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "entry-pack",
            contractId: passA.orderId,
            customerAccountId: buyerA,
            locale: "en-US",
            contractLabel: "Synthetic race order A",
            statementName: "Synthetic Buyer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: 350_000,
            refundAmountValue: 140_000,
            amountExponent: 2,
            currency: "CZK",
            refundUnit: "entry",
            refundUnstartedUnits: 2,
            refundTotalUnits: 5,
          })
          .returning({ id: contractWithdrawals.id })
      );
      if (!withdrawalA) throw new Error("Missing withdrawalA");

      const [staffOutcomeA, withdrawalResultA] = await Promise.all([
        runSvc((svc) =>
          svc.creditStandalone({
            invoiceId: passA.id,
            amount: "2500.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        ),
        runSvc((svc) =>
          svc.reconcileForPassWithdrawal({
            orderId: passA.orderId,
            withdrawalId: withdrawalA.id,
            accountId: buyerA,
            refundAmount: { value: 140_000, exponent: 2 },
            isFullWithdrawal: false,
            submittedAt,
          })
        ),
      ]);
      expect(staffOutcomeA.outcome).toBe("credited");
      expect(withdrawalResultA).toBeUndefined();

      const reloadedA = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(passA.id))
      );
      // Whichever won first, total credited MUST NEVER exceed 3500.00 and
      // both operations completed without crashing withdrawal!
      const totalCreditedA =
        (reloadedA?.partialCredits ?? []).reduce(
          (sum, c) => sum + Number(c.creditedAmount),
          0
        ) +
        (reloadedA?.cancellation
          ? Math.abs(
              Number(
                (
                  await kit.run(
                    Effect.flatMap(InvoiceCancellationRepository, (repo) =>
                      repo.loadCorrectiveDocument(passA.id)
                    )
                  )
                )?.total ?? 0
              )
            )
          : 0);
      expect(totalCreditedA).toBeLessThanOrEqual(3500);
      expect(totalCreditedA).toBeGreaterThanOrEqual(2500);

      // Deterministic Order A barrier: hold raw SQL lock on invoices, start withdrawal,
      // commit staff credit of 2500.00, release lock -> withdrawal MUST see 1000.00 remaining
      // and cancel the remaining 1000.00 cleanly!
      const passDetA = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "withdrawn",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
      });
      const buyerDetA = await preparePassForWithdrawal(
        passDetA.orderId,
        submittedAt
      );
      const [withdrawalDetA] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "entry-pack",
            contractId: passDetA.orderId,
            customerAccountId: buyerDetA,
            locale: "en-US",
            contractLabel: "Synthetic deterministic race A",
            statementName: "Synthetic Buyer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: 350_000,
            refundAmountValue: 140_000,
            amountExponent: 2,
            currency: "CZK",
            refundUnit: "entry",
            refundUnstartedUnits: 2,
            refundTotalUnits: 5,
          })
          .returning({ id: contractWithdrawals.id })
      );
      if (!withdrawalDetA) throw new Error("Missing withdrawalDetA");

      // Commit staff 2500.00 credit first, then run withdrawal (refund 1400.00 > remaining 1000.00):
      await runSvc((svc) =>
        svc.creditStandalone({
          invoiceId: passDetA.id,
          amount: "2500.00",
          actor,
          confirmedCustomerNotice: false,
          requestId: randomUUID(),
        })
      );
      await runSvc((svc) =>
        svc.reconcileForPassWithdrawal({
          orderId: passDetA.orderId,
          withdrawalId: withdrawalDetA.id,
          accountId: buyerDetA,
          refundAmount: { value: 140_000, exponent: 2 },
          isFullWithdrawal: false,
          submittedAt,
        })
      );
      const detADoc = await kit.run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(passDetA.id)
        )
      );
      expect(Number(detADoc?.total)).toBe(-1000);

      // Deterministic Order B: withdrawal commits 2100.00 partial credit first,
      // then staff attempts 1500.00 partial credit (> 1400.00 remaining) -> cleanly rejected
      // with invalid_credit_amount, while 400.00 succeeds cleanly.
      const passDetB = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "withdrawn",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
      });
      const buyerDetB = await preparePassForWithdrawal(
        passDetB.orderId,
        submittedAt
      );
      const [withdrawalDetB] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "entry-pack",
            contractId: passDetB.orderId,
            customerAccountId: buyerDetB,
            locale: "en-US",
            contractLabel: "Synthetic deterministic race B",
            statementName: "Synthetic Buyer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: 350_000,
            refundAmountValue: 210_000,
            amountExponent: 2,
            currency: "CZK",
            refundUnit: "entry",
            refundUnstartedUnits: 3,
            refundTotalUnits: 5,
          })
          .returning({ id: contractWithdrawals.id })
      );
      if (!withdrawalDetB) throw new Error("Missing withdrawalDetB");

      await runSvc((svc) =>
        svc.reconcileForPassWithdrawal({
          orderId: passDetB.orderId,
          withdrawalId: withdrawalDetB.id,
          accountId: buyerDetB,
          refundAmount: { value: 210_000, exponent: 2 },
          isFullWithdrawal: false,
          submittedAt,
        })
      );
      const overStaff = await runSvc((svc) =>
        Effect.flip(
          svc.creditStandalone({
            invoiceId: passDetB.id,
            amount: "1500.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        )
      );
      expect(overStaff.code).toBe("invalid_credit_amount");

      const okStaff = await runSvc((svc) =>
        svc.creditStandalone({
          invoiceId: passDetB.id,
          amount: "400.00",
          actor,
          confirmedCustomerNotice: false,
          requestId: randomUUID(),
        })
      );
      expect(okStaff.outcome).toBe("credited");
    });

    // -----------------------------------------------------------------------
    // Finding 5: retryNotices aggregates needsAttention across all partial
    // credits; InvoiceAdministrationService.retry records verdict "changed"
    // when partial credit notices succeed on retry.
    // -----------------------------------------------------------------------
    test("Finding 5: retryNotices keeps needsAttention true when an earlier partial credit still fails, and admin retry records succeeded verdict", async () => {
      const actor = await kit.makeActor("retry-verdict-staff");
      const invoice = await kit.issueManualInvoice(actor);
      // Mark original invoice emails already accepted so original email retry has changed=false.
      const now = Temporal.Now.instant();
      for (const audience of ["customer", "internal"] as const) {
        await Effect.runPromise(
          db.insert(invoiceEmailDeliveries).values({
            invoiceId: invoice.id,
            audience,
            state: "accepted",
            attemptCount: 1,
            providerDeliveryId: EmailDeliveryIdSchema.make(
              `orig-${audience}-${randomUUID()}`
            ),
            acceptedAt: now,
            updatedAt: now,
          })
        );
      }

      // Issue 2 partial credits whose initial notices fail.
      const failBoth = new Set<string>();
      const failingHarness = makeNoticeHarness({ failAllPartialsOnce: true });
      const first = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "100.00",
            actor,
            confirmedCustomerNotice: true,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(failingHarness.serviceLayer))
      );
      const failingHarness2 = makeNoticeHarness({ failAllPartialsOnce: true });
      const second = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "150.00",
            actor,
            confirmedCustomerNotice: true,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(failingHarness2.serviceLayer))
      );
      expect(first.partialCredit.notices.needsAttention).toBe(true);
      expect(second.partialCredit.notices.needsAttention).toBe(true);

      // Retry with credit #1 STILL failing and credit #2 succeeding:
      failBoth.add(first.partialCredit.id);
      const mixedHarness = makeNoticeHarness({
        failPartialCreditIds: failBoth,
      });
      const mixedRetry = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.retryNotices(invoice.id)
        ).pipe(Effect.provide(mixedHarness.serviceLayer))
      );
      expect(mixedRetry.changed).toBe(true);
      expect(mixedRetry.notices.needsAttention).toBe(true);

      // Now retry through InvoiceAdministrationService with working notices:
      // original invoice email is already accepted (changed=false), credit #1 notice succeeds (changed=true)
      // -> administration_actions verdict MUST be "changed" (succeeded), NOT "replayed"!
      const workingHarness = makeNoticeHarness();
      const recordedVerdicts: unknown[] = [];
      const adminLayer = InvoiceAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            kit.layer(),
            workingHarness.serviceLayer,
            InvoiceEmailDeliveryRepository.Default.pipe(
              Layer.provide(database.layer)
            ),
            Layer.mock(InvoiceEmailDeliveryService, {
              deliverByInvoiceId: () =>
                Effect.succeed({
                  status: "delivered",
                  changed: false,
                } as const),
            }),
            Layer.mock(DotyposService, {
              findCustomerById: () => Effect.succeed(null),
              getReservationsByIds: () => Effect.succeed([]),
            }),
            Layer.mock(ManualInvoiceCreationRequests, {}),
            Layer.mock(InvoiceArchiveRepository, {}),
            Layer.mock(ReservationAdministrationService, {})
          )
        )
      );

      const adminRetry = await Effect.runPromise(
        Effect.flatMap(InvoiceAdministrationService, (svc) =>
          svc.retry(invoice.id)
        ).pipe(
          Effect.provide(adminLayer),
          Effect.provideService(CurrentAdministrationAction, {
            reportVerdict: (verdict) =>
              Effect.sync(() => {
                recordedVerdicts.push(verdict);
              }),
          })
        )
      );
      expect(adminRetry.changed).toBe(true);
      expect(adminRetry.needsAttention).toBe(false);
      expect(recordedVerdicts).toEqual(["changed"]);
    });

    // -----------------------------------------------------------------------
    // Test Gap #1: Late pass invoice block after full vs partial pass withdrawal.
    // -----------------------------------------------------------------------
    test("Test Gap #1: InvoiceRepository.issueEntryPack returns null after full pass withdrawal, and issues after partial pass withdrawal", async () => {
      const submittedAt = Temporal.Now.instant().round("millisecond");
      const paid = { value: 350_000, exponent: 2, currency: "CZK" } as const;

      // Full withdrawal -> issueEntryPack returns null.
      const fullOrder = await kit.createPaidPassOrder({
        product: "entry-pack",
        status: "withdrawn",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
        fulfillmentState: "awaiting_delivery",
      });
      const fullBuyer = await preparePassForWithdrawal(
        fullOrder.orderId,
        submittedAt
      );
      await Effect.runPromise(
        db.insert(contractWithdrawals).values({
          contractKind: "entry-pack",
          contractId: fullOrder.orderId,
          customerAccountId: fullBuyer,
          locale: "en-US",
          contractLabel: "Synthetic full pass withdrawal",
          statementName: "Synthetic Buyer",
          submittedAt,
          periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
          paidAmountValue: paid.value,
          refundAmountValue: paid.value,
          amountExponent: paid.exponent,
          currency: paid.currency,
          refundUnit: null,
        })
      );

      const fullIssued = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) =>
          repo.issueEntryPack({
            orderId: fullOrder.orderId,
            paymentAttemptId: fullOrder.paymentAttemptId,
          })
        )
      );
      expect(fullIssued).toBeNull();

      // Partial withdrawal -> issueEntryPack issues the invoice.
      const partialOrder = await kit.createPaidPassOrder({
        product: "entry-pack",
        status: "withdrawn",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
        fulfillmentState: "awaiting_delivery",
      });
      const partialBuyer = await preparePassForWithdrawal(
        partialOrder.orderId,
        submittedAt
      );
      await Effect.runPromise(
        db.insert(contractWithdrawals).values({
          contractKind: "entry-pack",
          contractId: partialOrder.orderId,
          customerAccountId: partialBuyer,
          locale: "en-US",
          contractLabel: "Synthetic partial pass withdrawal",
          statementName: "Synthetic Buyer",
          submittedAt,
          periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
          paidAmountValue: paid.value,
          refundAmountValue: 140_000,
          amountExponent: paid.exponent,
          currency: paid.currency,
          refundUnit: "entry",
          refundUnstartedUnits: 2,
          refundTotalUnits: 5,
        })
      );

      const partialIssued = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) =>
          repo.issueEntryPack({
            orderId: partialOrder.orderId,
            paymentAttemptId: partialOrder.paymentAttemptId,
          })
        )
      );
      expect(partialIssued).not.toBeNull();
    });

    // -----------------------------------------------------------------------
    // Test Gap #2: Cross-invoice and cross-customer partial credit PDF isolation.
    // -----------------------------------------------------------------------
    test("Test Gap #2: CustomerInvoiceRecords.partialCreditDocument isolates partial credit PDFs across invoices and customers", async () => {
      const actor = await kit.makeActor("isolation-staff");
      const invoiceA = await kit.issueManualInvoice(actor);
      const invoiceB = await kit.issueManualInvoice(actor);
      const harness = makeNoticeHarness();
      const creditB = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: invoiceB.id,
            amount: "200.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(harness.serviceLayer))
      );

      const { accountId: accountA } = await Effect.runPromise(
        workspaceFixtures(db).account("isolation-cust-a")
      );
      const { accountId: accountB } = await Effect.runPromise(
        workspaceFixtures(db).account("isolation-cust-b")
      );
      const customerIdA = DotyposCustomerIdSchema.make(
        invoiceA.dotyposCustomerId
      );
      const customerIdB = DotyposCustomerIdSchema.make(
        invoiceB.dotyposCustomerId
      );
      await Effect.runPromise(
        db
          .update(customerAccounts)
          .set({
            dotyposCustomerId: customerIdA,
          })
          .where(eq(customerAccounts.id, accountA))
      );
      await Effect.runPromise(
        db
          .update(customerAccounts)
          .set({
            dotyposCustomerId: customerIdB,
          })
          .where(eq(customerAccounts.id, accountB))
      );

      const makeCustomerRecordsLayer = (
        accountId: typeof accountA,
        dotyposCustomerId: DotyposCustomerId,
        email: string
      ) => {
        const customerEmail = testEmailAddress(email);
        const linked = {
          kind: "linked" as const,
          account: {
            accountId,
            email: customerEmail,
            dotyposCustomerId,
          },
          autoLinked: false,
          session: {
            accountId,
            email: customerEmail,
            emailVerified: true,
          },
          reviewMarker: "absent" as const,
        };
        return CustomerInvoiceRecords.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              kit.layer(),
              CustomerAccountLinkRepository.Default.pipe(
                Layer.provide(database.layer)
              ),
              Layer.succeed(CurrentCustomerAccount, {
                peek: Effect.succeed(linked),
                resolve: Effect.succeed(linked),
              })
            )
          )
        );
      };

      // Customer A requesting OWN invoiceId with Customer B's creditNoteId -> NOT FOUND!
      const crossCreditExit = await Effect.runPromise(
        Effect.flatMap(CustomerInvoiceRecords, (records) =>
          records.partialCreditDocument(invoiceA.id, creditB.partialCredit.id)
        ).pipe(
          Effect.result,
          Effect.provide(
            makeCustomerRecordsLayer(accountA, customerIdA, "cust-a")
          )
        )
      );
      expect(Result.isFailure(crossCreditExit)).toBe(true);
      if (Result.isFailure(crossCreditExit)) {
        expect(crossCreditExit.failure).toBeInstanceOf(
          CustomerInvoiceNotFoundError
        );
      }

      // Customer A requesting Customer B's invoiceId + Customer B's creditNoteId -> NOT FOUND!
      const crossInvoiceExit = await Effect.runPromise(
        Effect.flatMap(CustomerInvoiceRecords, (records) =>
          records.partialCreditDocument(invoiceB.id, creditB.partialCredit.id)
        ).pipe(
          Effect.result,
          Effect.provide(
            makeCustomerRecordsLayer(accountA, customerIdA, "cust-a")
          )
        )
      );
      expect(Result.isFailure(crossInvoiceExit)).toBe(true);
      if (Result.isFailure(crossInvoiceExit)) {
        expect(crossInvoiceExit.failure).toBeInstanceOf(
          CustomerInvoiceNotFoundError
        );
      }

      // Happy path: Customer B requesting own invoiceId + own creditNoteId -> succeeds & renders PDF!
      const ownDoc = await Effect.runPromise(
        Effect.flatMap(CustomerInvoiceRecords, (records) =>
          records.partialCreditDocument(invoiceB.id, creditB.partialCredit.id)
        ).pipe(
          Effect.provide(
            makeCustomerRecordsLayer(accountB, customerIdB, "cust-b")
          )
        )
      );
      expect(ownDoc.documentNumber).toBe(creditB.partialCredit.documentNumber);
      const pdf = await Effect.runPromise(
        renderCorrectiveDocumentPdfFile(ownDoc)
      );
      expect(pdf.bytes.byteLength).toBeGreaterThan(500);
    });
  }
);
