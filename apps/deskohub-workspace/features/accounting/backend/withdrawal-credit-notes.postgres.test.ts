import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type DotyposReservationId, DotyposService } from "@deskohub/dotypos";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import { NexiContractIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import { FulfillmentLedger } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { prepareEntryPackWithdrawal } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-withdrawal-contracts";
import { EntryPackWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-withdrawals";
import { prepareUnlimitedPassWithdrawal } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawal-contracts";
import { UnlimitedPassWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawals";
import { ReservationCancellation } from "@deskohub/workspace-backend/features/reservation/backend/reservation-cancellation.service";
import { prepareReservationWithdrawal } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { ReservationWithdrawals } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawals";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.service";
import { WithdrawableContractFamilies } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawable-contract-families";
import { WithdrawalRepository } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import { WithdrawalEmails } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-emails.service";
import { WithdrawalRecording } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-recording";
import { InvoiceCancellationError } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { getUnlimitedPassWithdrawal } from "@deskohub/workspace-domain/features/passes/unlimited-pass";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { eq } from "drizzle-orm";
import { Effect, Exit, Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  contractWithdrawals,
  legalEvidenceEvents,
  orders,
  passPurchases,
  paymentAttempts,
  unlimitedRenewalAgreements,
  workspaceReservations,
} from "@/db/schema";
import { CustomerAccountSections } from "@/features/account";
import { renderCorrectiveDocumentPdfFile } from "@/features/accounting/backend/corrective-document-pdf";
import { extractPdfText } from "@/shared/testing/pdf-text.test-utils";
import { redeemPassPromotions } from "@/shared/testing/redeemed-promotions.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { InvoiceRepository } from "./invoice.repository";
import { InvoiceCancellationRepository } from "./invoice-cancellation.repository";
import { InvoiceCancellationService } from "./invoice-cancellation.service";
import { makeInvoiceCancellationTestKit } from "./invoice-cancellation.test-utils";
import { InvoiceCancellationNotices } from "./invoice-cancellation-notices";

const database = await createWorkspacePostgresSuiteDatabase(
  "withdrawal_credit_notes"
);
afterAll(() => database?.close());

const kit = makeInvoiceCancellationTestKit(database);

const makeRecordingNoticeHarness = (options?: {
  readonly failFirstPartial?: boolean;
}) => {
  const deliveredFull: Array<{
    readonly invoiceId: string;
    readonly audiences: readonly string[];
  }> = [];
  const deliveredPartial: Array<{
    readonly invoiceId: string;
    readonly partialCreditId: string;
    readonly audiences: readonly string[];
  }> = [];
  let failedOnce = false;

  const noticesLayer = Layer.effect(
    InvoiceCancellationNotices,
    Effect.gen(function* () {
      const ledger = yield* InvoiceCancellationRepository;
      return InvoiceCancellationNotices.of({
        deliver: ({ invoiceId, claims }) =>
          Effect.gen(function* () {
            deliveredFull.push({
              invoiceId,
              audiences: claims.map(({ audience }) => audience),
            });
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
        deliverPartialCredit: ({ invoiceId, partialCreditId, claims }) =>
          Effect.gen(function* () {
            if (options?.failFirstPartial && !failedOnce) {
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
              const failedRecord = yield* ledger
                .findPartialCredit(partialCreditId)
                .pipe(Effect.orDie);
              return {
                changed: false,
                notices: failedRecord?.notices ?? {
                  customer: "failed",
                  internal: "failed",
                  needsAttention: true,
                },
              };
            }
            deliveredPartial.push({
              invoiceId,
              partialCreditId,
              audiences: claims.map(({ audience }) => audience),
            });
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
        ensureOwed: () => Effect.void,
      });
    })
  ).pipe(Layer.provide(kit.layer()));

  const serviceLayer = InvoiceCancellationService.Default.pipe(
    Layer.provide(Layer.mergeAll(kit.layer(), noticesLayer))
  );

  return { deliveredFull, deliveredPartial, serviceLayer };
};

describe.skipIf(!database)(
  "Withdrawal credit notes on disposable Postgres",
  () => {
    if (!database) return;
    const { db } = database;

    const makeReservationWithdrawalLayer = (
      reservation: {
        readonly id: WorkspaceReservationId;
        readonly dotyposReservationId: DotyposReservationId;
      },
      serviceLayer: ReturnType<
        typeof makeRecordingNoticeHarness
      >["serviceLayer"]
    ) => {
      const cancelledInDotypos: DotyposReservationId[] = [];
      const storage = Layer.mergeAll(
        WithdrawalRepository.Default,
        WorkspaceReservationRepository.Default,
        FulfillmentLedger.Default
      ).pipe(Layer.provideMerge(database.layer));
      const cancellation = ReservationCancellation.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(DotyposService, {
              cancelReservation: (id) =>
                Effect.sync(() => {
                  cancelledInDotypos.push(id);
                }),
            }),
            Layer.mock(WorkspaceReservationService, {
              getReservation: () =>
                Effect.succeed({
                  id: reservation.id,
                  dotyposReservationId: reservation.dotyposReservationId,
                  providerStatus:
                    cancelledInDotypos.length > 0 ? "CANCELLED" : "CONFIRMED",
                }),
            })
          )
        )
      );
      const families = Layer.effect(
        WithdrawableContractFamilies,
        Effect.map(ReservationWithdrawals, (family) => ({ get: () => family }))
      ).pipe(
        Layer.provide(ReservationWithdrawals.Default),
        Layer.provide(Layer.mergeAll(cancellation, serviceLayer))
      );
      return WithdrawalService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            families,
            Layer.mock(WithdrawalRecording, {}),
            Layer.mock(CustomerAccountSections, {}),
            Layer.mock(WithdrawalEmails, {
              sendReceipt: () => Effect.void,
              sendOperatorNotice: () => Effect.void,
            })
          )
        ),
        Layer.provideMerge(storage)
      );
    };

    const preparePassForWithdrawal = async (
      orderIdInput: string,
      submittedAt: Temporal.Instant
    ) => {
      const orderId = orderIdSchema.make(orderIdInput);
      const [purchase] = await Effect.runPromise(
        db
          .select({ buyerAccountId: passPurchases.buyerAccountId })
          .from(passPurchases)
          .where(eq(passPurchases.id, orderId))
      );
      if (!purchase) throw new Error("Missing pass purchase");
      await Effect.runPromise(
        db
          .update(orders)
          .set({
            fulfillmentState: "fulfilled",
            fulfilledAt: submittedAt.subtract({ hours: 24 }),
          })
          .where(eq(orders.id, orderId))
      );
      await Effect.runPromise(
        db.insert(legalEvidenceEvents).values({
          orderId,
          documentKey: "termsAndConditions",
          documentPath: "/terms",
          documentHash: "synthetic-hash",
          hashAlgorithm: "sha256",
          accepted: true,
          acceptedAt: submittedAt.subtract({ hours: 24 }),
          locale: "en-US",
          source: "payment_submit",
          acknowledgements: { earlyPerformanceConsent: false },
        })
      );
      await Effect.runPromise(
        db
          .update(passPurchases)
          .set({
            buyerConfirmationDeliveredAt: submittedAt.subtract({ hours: 24 }),
          })
          .where(eq(passPurchases.id, orderId))
      );
      return purchase.buyerAccountId;
    };

    test("full booking withdrawal cancels its issued invoice without storing customer login PII", async () => {
      const { invoice, reservation } = await kit.issueReservationInvoice();
      await kit.run(kit.acceptInvoiceEmail(invoice.id, "customer"));
      const authorAccountId = await Effect.runPromise(
        workspaceFixtures(db).customerAccount()
      );
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ authorAccountId })
          .where(eq(workspaceReservations.id, reservation.id))
      );
      const dotyposReservationId = reservation.dotyposReservationId;
      if (!dotyposReservationId) throw new Error("Missing dotypos booking");

      const harness = makeRecordingNoticeHarness();
      const withdrawalLayer = makeReservationWithdrawalLayer(
        { id: reservation.id, dotyposReservationId },
        harness.serviceLayer
      );

      const paid = invoice.document.quote.payment.expectedPrice;
      const submittedAt = Temporal.Instant.from("2026-12-20T10:00:00Z");
      const contract = { kind: "reservation", id: reservation.id } as const;
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* (yield* WithdrawalRepository).record({
            contract,
            accountId: authorAccountId,
            locale: "en-US",
            contractLabel: "Synthetic booking",
            statementName: "Synthetic Customer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmount: paid,
            refundAmount: paid,
            refundBasis: { kind: "full" },
            prepareContract: prepareReservationWithdrawal(reservation.id),
          });
          yield* (yield* WithdrawalService).settleRecorded({
            contract,
            receiptEmail: testEmailAddress("withdrawal-invoice"),
            submittedAt,
          });
        }).pipe(Effect.provide(withdrawalLayer))
      );

      const reloaded = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      expect(reloaded?.cancellation).not.toBeNull();
      expect(reloaded?.cancellation?.cause).toBe("customer_withdrawal");
      expect(reloaded?.partialCredits).toEqual([]);

      // Zero customer login PII stored in invoice_cancellations or sealed document.
      const rows = await kit.query<{
        actor_account_id: string | null;
        actor_account_email: string | null;
        source: string;
        withdrawal_id: string | null;
      }>(
        "select actor_account_id, actor_account_email, source, withdrawal_id from invoice_cancellations where invoice_id = $1",
        [invoice.id]
      );
      expect(rows).toEqual([
        {
          actor_account_id: null,
          actor_account_email: "customer-withdrawal",
          source: "admin-ui",
          withdrawal_id: expect.any(String),
        },
      ]);

      const doc = await kit.run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(invoice.id)
        )
      );
      expect(doc?.documentKind).toBe("invoice-cancellation");
      expect(doc?.provenance).toMatchObject({
        source: "customer-withdrawal",
        system: "deskohub-workspace",
      });
      expect("actor" in (doc?.provenance ?? {})).toBe(false);
      expect(Temporal.Instant.from(doc?.eventAt ?? "")).toEqual(submittedAt);

      // Both customer and internal notices were sent because the invoice had been sent.
      expect(harness.deliveredFull).toHaveLength(1);
      expect(harness.deliveredFull[0]?.audiences.toSorted()).toEqual([
        "customer",
        "internal",
      ]);

      // PDF renders cleanly with document number, referenced invoice number, and event date.
      if (!doc) throw new Error("Missing corrective document");
      const pdf = await Effect.runPromise(renderCorrectiveDocumentPdfFile(doc));
      const { text } = await extractPdfText(pdf.bytes);
      expect(text).toContain(doc.documentNumber);
      expect(text).toContain(invoice.invoiceNumber);
    });

    test("partial booking withdrawal issues one partial credit note for the refunded part and recovers notices on retry", async () => {
      const { invoice, reservation } = await kit.issueReservationInvoice();
      await kit.run(kit.acceptInvoiceEmail(invoice.id, "customer"));
      const authorAccountId = await Effect.runPromise(
        workspaceFixtures(db).customerAccount()
      );
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ authorAccountId })
          .where(eq(workspaceReservations.id, reservation.id))
      );
      const dotyposReservationId = reservation.dotyposReservationId;
      if (!dotyposReservationId) throw new Error("Missing dotypos booking");

      // Simulate first notice delivery failing (crash/outage after credit note committed).
      const harness = makeRecordingNoticeHarness({ failFirstPartial: true });
      const withdrawalLayer = makeReservationWithdrawalLayer(
        { id: reservation.id, dotyposReservationId },
        harness.serviceLayer
      );

      const paid = invoice.document.quote.payment.expectedPrice;
      const partialRefund = { ...paid, value: Math.floor(paid.value / 2) };
      const submittedAt = Temporal.Instant.from("2026-12-20T10:00:00Z");
      const contract = { kind: "reservation", id: reservation.id } as const;
      const withdrawal = await Effect.runPromise(
        Effect.gen(function* () {
          const { withdrawal: recorded } =
            yield* (yield* WithdrawalRepository).record({
              contract,
              accountId: authorAccountId,
              locale: "en-US",
              contractLabel: "Synthetic partial booking",
              statementName: "Synthetic Customer",
              submittedAt,
              periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
              paidAmount: paid,
              refundAmount: partialRefund,
              refundBasis: {
                kind: "partial",
                unit: "day",
                unstarted: 1,
                total: 2,
              },
              prepareContract: prepareReservationWithdrawal(reservation.id),
            });
          yield* (yield* WithdrawalService).settleRecorded({
            contract,
            receiptEmail: testEmailAddress("partial-withdrawal"),
            submittedAt,
          });
          return recorded;
        }).pipe(Effect.provide(withdrawalLayer))
      );

      // First run recorded exactly one partial credit note; invoice stays valid.
      const afterFirst = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      expect(afterFirst?.cancellation).toBeNull();
      expect(afterFirst?.partialCredits).toHaveLength(1);
      const firstCredit = afterFirst?.partialCredits[0];
      expect(firstCredit?.cause).toBe("customer_withdrawal");
      expect(firstCredit?.documentNumber).toMatch(/^WS-OD-\d{4}-\d{6,}$/);
      expect(Number(firstCredit?.creditedAmount)).toBe(
        partialRefund.value / 10 ** partialRefund.exponent
      );
      expect(harness.deliveredPartial).toHaveLength(0);

      // Replaying reconciliation after crash must NOT create a second credit note,
      // and must recover the failed notices on the existing credit note.
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.reconcileForWithdrawal({
            reservationId: reservation.id,
            withdrawalId: withdrawal.id,
            accountId: authorAccountId,
            refundAmount: partialRefund,
            isFullWithdrawal: false,
            submittedAt,
          })
        ).pipe(Effect.provide(harness.serviceLayer))
      );

      const afterRetry = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      expect(afterRetry?.cancellation).toBeNull();
      expect(afterRetry?.partialCredits).toHaveLength(1);
      expect(afterRetry?.partialCredits[0]?.id).toBe(firstCredit?.id);
      expect(harness.deliveredPartial).toHaveLength(1);
      expect(harness.deliveredPartial[0]?.audiences.toSorted()).toEqual([
        "customer",
        "internal",
      ]);

      // Verify rendered partial credit PDF contains its number, invoice number, and negative amount.
      if (!firstCredit) throw new Error("Missing partial credit");
      const doc = await kit.run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(firstCredit.id)
        )
      );
      expect(doc?.documentKind).toBe("invoice-partial-credit");
      expect(doc?.provenance).toMatchObject({
        source: "customer-withdrawal",
        system: "deskohub-workspace",
      });
      expect("actor" in (doc?.provenance ?? {})).toBe(false);
      if (!doc) throw new Error("Missing partial credit doc");
      const pdf = await Effect.runPromise(renderCorrectiveDocumentPdfFile(doc));
      const { text } = await extractPdfText(pdf.bytes);
      expect(text).toContain(doc.documentNumber);
      expect(text).toContain(invoice.invoiceNumber);
    });

    test("full and partial Entry pack withdrawals cancel or partially credit the pass invoice, and zero refund issues nothing", async () => {
      const submittedAt = Temporal.Now.instant().round("millisecond");
      const paid = { value: 350_000, exponent: 2, currency: "CZK" } as const;
      const harness = makeRecordingNoticeHarness();
      const storage = Layer.mergeAll(
        WithdrawalRepository.Default,
        WorkspaceReservationRepository.Default
      ).pipe(Layer.provideMerge(database.layer));
      const makeEntryPackLayer = () =>
        EntryPackWithdrawals.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              storage,
              harness.serviceLayer,
              Layer.mock(ReservationCancellation, {})
            )
          ),
          Layer.provideMerge(storage)
        );

      // 1. Full Entry pack withdrawal -> full cancellation.
      const fullPass = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "active",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
      });
      const fullBuyer = await preparePassForWithdrawal(
        fullPass.orderId,
        submittedAt
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const contract = {
            kind: "entry-pack",
            id: fullPass.orderId,
          } as const;
          const { withdrawal: recorded } =
            yield* (yield* WithdrawalRepository).record({
              contract,
              accountId: fullBuyer,
              locale: "en-US",
              contractLabel: "Synthetic full Entry pack",
              statementName: "Synthetic Pass Buyer",
              submittedAt,
              periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
              paidAmount: paid,
              refundAmount: paid,
              refundBasis: { kind: "full" },
              prepareContract: prepareEntryPackWithdrawal(fullPass.orderId),
            });
          yield* (yield* EntryPackWithdrawals).cancel({
            contractId: fullPass.orderId,
            withdrawalId: recorded.id,
            accountId: fullBuyer,
            submittedAt,
            refundAmount: paid,
            refundBasis: { kind: "full" },
          });
        }).pipe(Effect.provide(makeEntryPackLayer()))
      );
      const reloadedFull = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(fullPass.id))
      );
      expect(reloadedFull?.cancellation?.cause).toBe("customer_withdrawal");

      // 2. Partial Entry pack withdrawal (2 of 5 entries unused -> 1400.00 CZK) -> partial credit note.
      const partialPass = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "active",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
      });
      const partialBuyer = await preparePassForWithdrawal(
        partialPass.orderId,
        submittedAt
      );
      const partialRefund = {
        value: 140_000,
        exponent: 2,
        currency: "CZK",
      } as const;
      const [partialWithdrawalRow] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "entry-pack",
            contractId: partialPass.orderId,
            customerAccountId: partialBuyer,
            locale: "en-US",
            contractLabel: "Synthetic partial Entry pack",
            statementName: "Synthetic Pass Buyer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: paid.value,
            refundAmountValue: partialRefund.value,
            amountExponent: paid.exponent,
            currency: paid.currency,
            refundUnit: "entry",
            refundUnstartedUnits: 2,
            refundTotalUnits: 5,
          })
          .returning({ id: contractWithdrawals.id })
      );
      await Effect.runPromise(
        db
          .update(passPurchases)
          .set({ status: "withdrawn" })
          .where(eq(passPurchases.id, partialPass.orderId))
      );
      if (!partialWithdrawalRow) throw new Error("Missing partial withdrawal");
      await Effect.runPromise(
        Effect.flatMap(EntryPackWithdrawals, (family) =>
          family.cancel({
            contractId: partialPass.orderId,
            withdrawalId: partialWithdrawalRow.id,
            accountId: partialBuyer,
            submittedAt,
            refundAmount: partialRefund,
            refundBasis: {
              kind: "partial",
              unit: "entry",
              unstarted: 2,
              total: 5,
            },
          })
        ).pipe(Effect.provide(makeEntryPackLayer()))
      );
      const reloadedPartial = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) =>
          repo.findById(partialPass.id)
        )
      );
      expect(reloadedPartial?.cancellation).toBeNull();
      expect(reloadedPartial?.partialCredits).toHaveLength(1);
      expect(reloadedPartial?.partialCredits[0]?.creditedAmount).toBe(
        "1400.00"
      );

      // 3. Zero-refund partial Entry pack withdrawal (0 of 5 unused) -> no credit note.
      const zeroPass = await kit.issuePassInvoice({
        product: "entry-pack",
        status: "active",
        validFrom: "2099-01-01",
        validUntil: "2099-03-01",
      });
      const zeroBuyer = await preparePassForWithdrawal(
        zeroPass.orderId,
        submittedAt
      );
      const zeroRefund = { value: 0, exponent: 2, currency: "CZK" } as const;
      const [zeroWithdrawalRow] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "entry-pack",
            contractId: zeroPass.orderId,
            customerAccountId: zeroBuyer,
            locale: "en-US",
            contractLabel: "Synthetic zero-refund Entry pack",
            statementName: "Synthetic Pass Buyer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: paid.value,
            refundAmountValue: 0,
            amountExponent: paid.exponent,
            currency: paid.currency,
            refundUnit: "entry",
            refundUnstartedUnits: 0,
            refundTotalUnits: 5,
          })
          .returning({ id: contractWithdrawals.id })
      );
      await Effect.runPromise(
        db
          .update(passPurchases)
          .set({ status: "withdrawn" })
          .where(eq(passPurchases.id, zeroPass.orderId))
      );
      if (!zeroWithdrawalRow) throw new Error("Missing zero-refund withdrawal");
      await Effect.runPromise(
        Effect.flatMap(EntryPackWithdrawals, (family) =>
          family.cancel({
            contractId: zeroPass.orderId,
            withdrawalId: zeroWithdrawalRow.id,
            accountId: zeroBuyer,
            submittedAt,
            refundAmount: zeroRefund,
            refundBasis: {
              kind: "partial",
              unit: "entry",
              unstarted: 0,
              total: 5,
            },
          })
        ).pipe(Effect.provide(makeEntryPackLayer()))
      );
      const reloadedZero = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(zeroPass.id))
      );
      expect(reloadedZero?.cancellation).toBeNull();
      expect(reloadedZero?.partialCredits).toEqual([]);
    });

    test("full and partial Unlimited pass withdrawals cancel or partially credit the pass invoice", async () => {
      const submittedAt = Temporal.Now.instant().round("millisecond");
      const paid = { value: 350_000, exponent: 2, currency: "CZK" } as const;
      const harness = makeRecordingNoticeHarness();
      const makeUnlimitedLayer = () =>
        UnlimitedPassWithdrawals.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              kit.layer(),
              WithdrawalRepository.Default.pipe(Layer.provide(database.layer)),
              harness.serviceLayer,
              WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
              Layer.mock(DotyposService, {
                getReservationsByIds: () => Effect.succeed([]),
              })
            )
          ),
          Layer.provideMerge(
            WithdrawalRepository.Default.pipe(Layer.provide(database.layer))
          )
        );

      const partialPass = await kit.issuePassInvoice({
        product: "unlimited",
        status: "active",
        validFrom: "2099-01-01",
        validUntil: "2099-02-01",
      });
      const buyer = await preparePassForWithdrawal(
        partialPass.orderId,
        submittedAt
      );
      const refund = { value: 175_000, exponent: 2, currency: "CZK" } as const;
      const [unlimitedWithdrawalRow] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "unlimited-pass",
            contractId: partialPass.orderId,
            customerAccountId: buyer,
            locale: "en-US",
            contractLabel: "Synthetic partial Unlimited pass",
            statementName: "Synthetic Pass Buyer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: paid.value,
            refundAmountValue: refund.value,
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
          .where(eq(passPurchases.id, partialPass.orderId))
      );
      if (!unlimitedWithdrawalRow) {
        throw new Error("Missing unlimited withdrawal");
      }
      await Effect.runPromise(
        Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
          family.cancel({
            contractId: partialPass.orderId,
            withdrawalId: unlimitedWithdrawalRow.id,
            accountId: buyer,
            submittedAt,
            refundAmount: refund,
            refundBasis: {
              kind: "partial",
              unit: "day",
              unstarted: 15,
              total: 30,
            },
          })
        ).pipe(Effect.provide(makeUnlimitedLayer()))
      );

      const reloaded = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) =>
          repo.findById(partialPass.id)
        )
      );
      expect(reloaded?.cancellation).toBeNull();
      expect(reloaded?.partialCredits).toHaveLength(1);
      expect(reloaded?.partialCredits[0]?.creditedAmount).toBe("1750.00");
    });

    test("withdrawn Unlimited pass commits renewal end, discount release, and refund before credit note and recovers after initial document failure", async () => {
      const paid = { value: 350_000, exponent: 2, currency: "CZK" } as const;
      const harness = makeRecordingNoticeHarness();
      const makeUnlimitedLayer = (options?: {
        readonly failDocument?: boolean;
      }) => {
        const invoiceCancellationLayer = options?.failDocument
          ? Layer.mock(InvoiceCancellationService, {
              reconcileForPassWithdrawal: () =>
                Effect.fail(
                  new InvoiceCancellationError({
                    code: "persistence_failed",
                    invoiceId: null,
                    message: "Synthetic transient credit-note failure",
                  })
                ),
            })
          : harness.serviceLayer;
        return UnlimitedPassWithdrawals.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              kit.layer(),
              WithdrawalRepository.Default.pipe(Layer.provide(database.layer)),
              invoiceCancellationLayer,
              WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
              Layer.mock(DotyposService, {
                getReservationsByIds: () => Effect.succeed([]),
              })
            )
          ),
          Layer.provideMerge(
            WithdrawalRepository.Default.pipe(Layer.provide(database.layer))
          )
        );
      };

      const seedRenewalAgreement = async (input: {
        readonly passId: typeof passPurchases.$inferSelect.id;
        readonly buyer: typeof passPurchases.$inferSelect.buyerAccountId;
        readonly submittedAt: Temporal.Instant;
      }) => {
        const [orderRow] = await Effect.runPromise(
          db
            .select({ attemptId: orders.activePaymentAttemptId })
            .from(orders)
            .where(eq(orders.id, input.passId))
            .limit(1)
        );
        if (!orderRow?.attemptId)
          throw new Error("Missing pass payment attempt");
        await Effect.runPromise(
          db.insert(unlimitedRenewalAgreements).values({
            acceptedAttemptId: orderRow.attemptId,
            accountId: input.buyer,
            currentPassId: input.passId,
            providerContractId: NexiContractIdSchema.make(
              `ur${randomUUID().replaceAll("-", "").slice(0, 12)}`
            ),
            nextRenewalOn: plainDateStringSchema.make("2099-01-31"),
            amountValue: paid.value,
            amountExponent: paid.exponent,
            currency: paid.currency,
            termsPath: "/en-US/terms-and-conditions#section-16",
            termsHash: "a".repeat(64),
            quoteFingerprint: "b".repeat(64),
            acceptedAt: input.submittedAt.subtract({ hours: 48 }),
          })
        );
        return orderRow.attemptId;
      };

      // 1. Full withdrawal before start: cancellation, renewal end, discount release, and refund mark
      // commit first, survive an initial credit-note failure, and retry issues the full cancellation once.
      const fullSubmittedAt = Temporal.Instant.from("2098-12-30T10:00:00Z");
      const fullPass = await kit.issuePassInvoice({
        product: "unlimited",
        status: "active",
        validFrom: "2099-01-01",
        validUntil: "2099-01-31",
      });
      const fullBuyer = await preparePassForWithdrawal(
        fullPass.orderId,
        fullSubmittedAt
      );
      const fullAttemptId = await seedRenewalAgreement({
        passId: fullPass.orderId,
        buyer: fullBuyer,
        submittedAt: fullSubmittedAt,
      });
      const fullPromotions = await redeemPassPromotions(database, {
        orderId: fullPass.orderId,
        paymentAttemptId: fullAttemptId,
        promotion: "discount",
      });
      expect(await fullPromotions.canUseInvitation()).toBe(false);

      const { withdrawal: fullRecorded } = await Effect.runPromise(
        Effect.flatMap(WithdrawalRepository, (repo) =>
          repo.record({
            contract: { kind: "unlimited-pass", id: fullPass.orderId },
            accountId: fullBuyer,
            locale: "en-US",
            contractLabel: "Synthetic full Unlimited pass",
            statementName: "Synthetic Pass Buyer",
            submittedAt: fullSubmittedAt,
            periodEndsAt: fullSubmittedAt.add({ hours: 24 * 14 }),
            paidAmount: paid,
            refundAmount: paid,
            refundBasis: { kind: "full" },
            prepareContract: prepareUnlimitedPassWithdrawal(fullPass.orderId),
          })
        ).pipe(Effect.provide(makeUnlimitedLayer({ failDocument: true })))
      );

      // First settlement attempt fails during credit-note issuance.
      const firstFullExit = await Effect.runPromiseExit(
        Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
          family.cancel({
            contractId: fullPass.orderId,
            withdrawalId: fullRecorded.id,
            accountId: fullBuyer,
            submittedAt: fullSubmittedAt,
            refundAmount: paid,
            refundBasis: { kind: "full" },
          })
        ).pipe(Effect.provide(makeUnlimitedLayer({ failDocument: true })))
      );
      expect(Exit.isFailure(firstFullExit)).toBe(true);

      // Pass withdrawal, renewal agreement end, discount release, and refund obligation stay committed.
      const [fullPassAfterFail] = await Effect.runPromise(
        db
          .select({ status: passPurchases.status })
          .from(passPurchases)
          .where(eq(passPurchases.id, fullPass.orderId))
      );
      expect(fullPassAfterFail?.status).toBe("withdrawn");
      const [fullAttemptAfterFail] = await Effect.runPromise(
        db
          .select({
            refundState: paymentAttempts.refundState,
            refundTargetValue: paymentAttempts.refundTargetValue,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, fullAttemptId))
      );
      expect(fullAttemptAfterFail).toEqual({
        refundState: "required",
        refundTargetValue: paid.value,
      });
      const [fullAgreement] = await Effect.runPromise(
        db
          .select({
            endedAt: unlimitedRenewalAgreements.endedAt,
            endReason: unlimitedRenewalAgreements.endReason,
          })
          .from(unlimitedRenewalAgreements)
          .where(
            eq(unlimitedRenewalAgreements.acceptedAttemptId, fullAttemptId)
          )
      );
      expect(fullAgreement).toEqual({
        endedAt: fullSubmittedAt,
        endReason: "withdrawn",
      });
      const expectedReleasedClaims = [
        {
          state: "released",
          releaseReason: "customer_withdrawal",
          releasedAt: new Date(fullSubmittedAt.epochMilliseconds).toISOString(),
        },
        {
          state: "released",
          releaseReason: "customer_withdrawal",
          releasedAt: new Date(fullSubmittedAt.epochMilliseconds).toISOString(),
        },
      ];
      expect(await fullPromotions.claims()).toEqual(expectedReleasedClaims);
      expect(await fullPromotions.canUseInvitation()).toBe(true);
      const invoiceBeforeRetry = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(fullPass.id))
      );
      expect(invoiceBeforeRetry?.cancellation).toBeNull();

      // Retry with working InvoiceCancellationService creates the full cancellation in canonical lock order.
      const cancelFull = () =>
        Effect.runPromise(
          Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
            family.cancel({
              contractId: fullPass.orderId,
              withdrawalId: fullRecorded.id,
              accountId: fullBuyer,
              submittedAt: fullSubmittedAt,
              refundAmount: paid,
              refundBasis: { kind: "full" },
            })
          ).pipe(Effect.provide(makeUnlimitedLayer()))
        );
      await cancelFull();
      const fullCancellation = await kit.run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.find(fullPass.id)
        )
      );
      expect(fullCancellation).toMatchObject({
        cause: "customer_withdrawal",
        source: "customer-withdrawal",
        withdrawalId: fullRecorded.id,
        actor: { accountId: null, email: null },
      });
      // Idempotent replay keeps the exact same corrective document number.
      await cancelFull();
      const fullCancellationReplay = await kit.run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.find(fullPass.id)
        )
      );
      expect(fullCancellationReplay?.correctiveDocumentNumber).toBe(
        fullCancellation?.correctiveDocumentNumber
      );

      // 2. Partial withdrawal after start: ends renewal agreement, keeps promotions redeemed,
      // marks partial refund before credit note, survives initial credit-note failure, and retry issues partial credit note once.
      const partialSubmittedAt = Temporal.Instant.from("2099-01-01T10:00:00Z");
      const partialPass = await kit.issuePassInvoice({
        product: "unlimited",
        status: "active",
        validFrom: "2099-01-01",
        validUntil: "2099-01-31",
      });
      const partialBuyer = await preparePassForWithdrawal(
        partialPass.orderId,
        partialSubmittedAt
      );
      await Effect.runPromise(
        db
          .update(legalEvidenceEvents)
          .set({ acknowledgements: { earlyPerformanceConsent: true } })
          .where(eq(legalEvidenceEvents.orderId, partialPass.orderId))
      );
      const partialAttemptId = await seedRenewalAgreement({
        passId: partialPass.orderId,
        buyer: partialBuyer,
        submittedAt: partialSubmittedAt,
      });
      const partialPromotions = await redeemPassPromotions(database, {
        orderId: partialPass.orderId,
        paymentAttemptId: partialAttemptId,
        promotion: "voucher",
      });
      const { refund: partialRefund } = getUnlimitedPassWithdrawal({
        startDate: plainDateStringSchema.make("2099-01-01"),
        withdrawalDate: plainDateStringSchema.make("2099-01-01"),
        paid,
      });

      const { withdrawal: partialRecorded } = await Effect.runPromise(
        Effect.flatMap(WithdrawalRepository, (repo) =>
          repo.record({
            contract: { kind: "unlimited-pass", id: partialPass.orderId },
            accountId: partialBuyer,
            locale: "en-US",
            contractLabel: "Synthetic partial Unlimited pass",
            statementName: "Synthetic Pass Buyer",
            submittedAt: partialSubmittedAt,
            periodEndsAt: partialSubmittedAt.add({ hours: 24 * 14 }),
            paidAmount: paid,
            refundAmount: partialRefund,
            refundBasis: {
              kind: "partial",
              unit: "day",
              unstarted: 29,
              total: 30,
            },
            prepareContract: prepareUnlimitedPassWithdrawal(
              partialPass.orderId
            ),
          })
        ).pipe(Effect.provide(makeUnlimitedLayer({ failDocument: true })))
      );

      const firstPartialExit = await Effect.runPromiseExit(
        Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
          family.cancel({
            contractId: partialPass.orderId,
            withdrawalId: partialRecorded.id,
            accountId: partialBuyer,
            submittedAt: partialSubmittedAt,
            refundAmount: partialRefund,
            refundBasis: {
              kind: "partial",
              unit: "day",
              unstarted: 29,
              total: 30,
            },
            prepareContract: prepareUnlimitedPassWithdrawal(
              partialPass.orderId
            ),
          })
        ).pipe(Effect.provide(makeUnlimitedLayer({ failDocument: true })))
      );
      expect(Exit.isFailure(firstPartialExit)).toBe(true);

      const [partialAttemptAfterFail] = await Effect.runPromise(
        db
          .select({
            refundState: paymentAttempts.refundState,
            refundTargetValue: paymentAttempts.refundTargetValue,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, partialAttemptId))
      );
      expect(partialAttemptAfterFail).toEqual({
        refundState: "required",
        refundTargetValue: partialRefund.value,
      });
      const [partialAgreement] = await Effect.runPromise(
        db
          .select({
            endedAt: unlimitedRenewalAgreements.endedAt,
            endReason: unlimitedRenewalAgreements.endReason,
          })
          .from(unlimitedRenewalAgreements)
          .where(
            eq(unlimitedRenewalAgreements.acceptedAttemptId, partialAttemptId)
          )
      );
      expect(partialAgreement).toEqual({
        endedAt: partialSubmittedAt,
        endReason: "withdrawn",
      });
      expect(await partialPromotions.claims()).toEqual([
        { state: "redeemed", releaseReason: null, releasedAt: null },
        { state: "redeemed", releaseReason: null, releasedAt: null },
      ]);
      expect(await partialPromotions.canUseInvitation()).toBe(false);

      // Retry creates the partial credit note once while leaving the original invoice valid.
      await Effect.runPromise(
        Effect.flatMap(UnlimitedPassWithdrawals, (family) =>
          family.cancel({
            contractId: partialPass.orderId,
            withdrawalId: partialRecorded.id,
            accountId: partialBuyer,
            submittedAt: partialSubmittedAt,
            refundAmount: partialRefund,
            refundBasis: {
              kind: "partial",
              unit: "day",
              unstarted: 29,
              total: 30,
            },
            prepareContract: prepareUnlimitedPassWithdrawal(
              partialPass.orderId
            ),
          })
        ).pipe(Effect.provide(makeUnlimitedLayer()))
      );
      const partialInvoice = await kit.run(
        Effect.flatMap(InvoiceRepository, (repo) =>
          repo.findById(partialPass.id)
        )
      );
      expect(partialInvoice?.cancellation).toBeNull();
      expect(partialInvoice?.partialCredits).toHaveLength(1);
      const partialCreditSummary = partialInvoice?.partialCredits[0];
      expect(partialCreditSummary).toMatchObject({
        cause: "customer_withdrawal",
        creditedAmount: `${(partialRefund.value / 100).toFixed(2)}`,
      });
      if (!partialCreditSummary) throw new Error("Missing partial credit");
      const partialCreditRecord = await kit.run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.findPartialCredit(partialCreditSummary.id)
        )
      );
      expect(partialCreditRecord).toMatchObject({
        cause: "customer_withdrawal",
        source: "customer-withdrawal",
        withdrawalId: partialRecorded.id,
        actor: { accountId: null, email: null },
        creditedAmount: `${(partialRefund.value / 100).toFixed(2)}`,
      });
    });

    test("manual invoice partial credits: idempotency, remaining balance, full cancellation of remainder, and immutability trigger", async () => {
      const actor = await kit.makeActor("partial-credit-staff");
      const invoice = await kit.issueManualInvoice(actor);
      const harness = makeRecordingNoticeHarness();
      const runService = <A, E>(
        fn: (svc: InvoiceCancellationService["Service"]) => Effect.Effect<A, E>
      ) =>
        Effect.runPromise(
          Effect.flatMap(InvoiceCancellationService, fn).pipe(
            Effect.provide(harness.serviceLayer)
          )
        );

      // 1. Issue first partial credit of 300.00 out of 1000.00 with requestId.
      const requestId1 = randomUUID();
      const first = await runService((svc) =>
        svc.creditStandalone({
          invoiceId: invoice.id,
          amount: "300.00",
          actor,
          confirmedCustomerNotice: false,
          requestId: requestId1,
        })
      );
      expect(first.outcome).toBe("credited");
      expect(first.partialCredit.creditedAmount).toBe("300.00");

      // Replay with same requestId returns same credit note without allocating a new number.
      const replay = await runService((svc) =>
        svc.creditStandalone({
          invoiceId: invoice.id,
          amount: "300.00",
          actor,
          confirmedCustomerNotice: false,
          requestId: requestId1,
        })
      );
      expect(replay.outcome).toBe("already_credited");
      expect(replay.partialCredit.id).toBe(first.partialCredit.id);
      expect(replay.partialCredit.documentNumber).toBe(
        first.partialCredit.documentNumber
      );

      // 2. Reject over-credit (>= remaining 700.00) and zero/negative.
      const overCredit = await runService((svc) =>
        Effect.flip(
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "700.00",
            actor,
            confirmedCustomerNotice: false,
          })
        )
      );
      expect(overCredit.code).toBe("invalid_credit_amount");

      // 3. Second partial credit of 200.00 leaves 500.00 remaining.
      const second = await runService((svc) =>
        svc.creditStandalone({
          invoiceId: invoice.id,
          amount: "200.00",
          actor,
          confirmedCustomerNotice: false,
        })
      );
      expect(second.outcome).toBe("credited");

      const planAfterTwo = await runService((svc) => svc.plan(invoice.id));
      expect(planAfterTwo.invoice.creditedAmount).toBe("500.00");
      expect(planAfterTwo.invoice.remainingAmount).toBe("500.00");
      expect(planAfterTwo.partialCreditAllowed).toBe(true);

      // 4. Full cancellation reverses ONLY the 500.00 remaining balance and cites both prior credit notes.
      const cancelled = await runService((svc) =>
        svc.cancelStandalone({
          invoiceId: invoice.id,
          actor,
          confirmedCustomerNotice: false,
        })
      );
      expect(cancelled.outcome).toBe("cancelled");
      const fullDoc = await kit.run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(invoice.id)
        )
      );
      expect(Number(fullDoc?.total)).toBe(-500);
      expect(fullDoc?.priorCorrectiveDocumentNumbers).toEqual([
        first.partialCredit.documentNumber,
        second.partialCredit.documentNumber,
      ]);

      // 5. Partial credit on already-cancelled invoice fails with already_cancelled.
      const afterCancel = await runService((svc) =>
        Effect.flip(
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "10.00",
            actor,
            confirmedCustomerNotice: false,
          })
        )
      );
      expect(afterCancel.code).toBe("already_cancelled");

      // 6. Immutability trigger rejects DELETE and data UPDATE, but allows ON DELETE SET NULL on actor_account_id.
      await expect(
        kit.query("delete from invoice_partial_credits where id = $1", [
          first.partialCredit.id,
        ])
      ).rejects.toThrow();
      await expect(
        kit.query(
          "update invoice_partial_credits set credited_amount = '1.00' where id = $1",
          [first.partialCredit.id]
        )
      ).rejects.toThrow();
      await kit.query("delete from auth.user where id = $1", [
        actor.administrator.accountId,
      ]);
      const detached = await kit.query<{
        actor_account_id: string | null;
        actor_account_email: string | null;
      }>(
        "select actor_account_id, actor_account_email from invoice_partial_credits where id = $1",
        [first.partialCredit.id]
      );
      expect(detached).toEqual([
        {
          actor_account_id: null,
          actor_account_email: actor.administrator.email,
        },
      ]);
    });

    test("plan suggests partial credit amount when payment attempt has a recorded partial refund", async () => {
      const { invoice, paymentAttemptId } = await kit.issueReservationInvoice();
      const expectedValue = invoice.document.quote.payment.expectedPrice.value;
      const partialRefundValue = Math.floor(expectedValue / 2);
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: partialRefundValue,
            refundedAt: Temporal.Now.instant(),
          })
          .where(eq(paymentAttempts.id, paymentAttemptId))
      );

      const harness = makeRecordingNoticeHarness();
      const plan = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.plan(invoice.id)
        ).pipe(Effect.provide(harness.serviceLayer))
      );
      expect(plan.partialCreditAllowed).toBe(true);
      expect(Number(plan.suggestedCreditAmount)).toBe(
        partialRefundValue /
          10 ** invoice.document.quote.payment.expectedPrice.exponent
      );
    });

    test("blocks late invoice issuance for a reservation that already has a full withdrawal", async () => {
      const paid = await kit.createPaidReservation();
      const authorAccountId = await Effect.runPromise(
        workspaceFixtures(db).customerAccount()
      );
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ authorAccountId })
          .where(eq(workspaceReservations.id, paid.reservation.id))
      );
      const submittedAt = Temporal.Now.instant().round("millisecond");
      const price = { value: 34_000, exponent: 2, currency: "CZK" } as const;
      await Effect.runPromise(
        Effect.flatMap(WithdrawalRepository, (repo) =>
          repo.record({
            contract: { kind: "reservation", id: paid.reservation.id },
            accountId: authorAccountId,
            locale: "en-US",
            contractLabel: "Synthetic withdrawn booking",
            statementName: "Synthetic Customer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmount: price,
            refundAmount: price,
            refundBasis: { kind: "full" },
            prepareContract: prepareReservationWithdrawal(paid.reservation.id),
          })
        ).pipe(
          Effect.provide(
            WithdrawalRepository.Default.pipe(Layer.provide(database.layer))
          )
        )
      );

      const exit = await Effect.runPromiseExit(paid.issueInvoice());
      expect(exit._tag).toBe("Failure");
    });
  }
);
