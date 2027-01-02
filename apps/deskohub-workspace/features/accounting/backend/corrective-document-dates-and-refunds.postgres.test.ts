import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DotyposCustomerIdSchema, DotyposService } from "@deskohub/dotypos";
import {
  EmailConfigTag,
  EmailDeliveryIdSchema,
  type EmailMessage,
  EmailServiceTag,
} from "@deskohub/email";
import { testEmailAddress } from "@deskohub/test-email";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { CustomerAccountLinkRepository } from "@deskohub/workspace-backend/features/account/backend/customer-account-link.repository";
import { CustomerInvoicesRpcHandlers } from "@deskohub/workspace-backend/features/account/customer-invoices-rpc-handlers";
import { InvoiceAdministrationService } from "@deskohub/workspace-backend/features/accounting/admin/invoice-administration.service";
import { ManualInvoiceCreationRequests } from "@deskohub/workspace-backend/features/accounting/admin/manual-invoice-creation-requests.service";
import {
  correctiveDocumentSchema,
  legacyCorrectiveDocumentSchema,
  storedPartialCreditDocumentSchema,
} from "@deskohub/workspace-backend/features/accounting/corrective-document-schema";
import { ReservationAdministrationService } from "@deskohub/workspace-backend/features/administration/reservation-administration.service";
import { PaymentRefundRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-refund.repository";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { InvoiceCancellationError } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  plainDateStringSchema,
  temporalInstantToPlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  Caller,
  CallerContext,
  CustomerInvoicesRpcs,
  correctiveDocumentFormatHeader,
  customerInvoiceRecordFormatHeader,
  extendedCustomerInvoiceRecordFormat,
  layerCallerContextClient,
  refundedAtCorrectiveDocumentFormat,
} from "@deskohub/workspace-rpc";
import { eq } from "drizzle-orm";
import {
  ConfigProvider,
  Effect,
  Exit,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  contractWithdrawals,
  customerAccounts,
  invoices,
  paymentAttempts,
  workspaceReservations,
} from "@/db/schema";
import { renderCorrectiveDocumentPdfFile } from "@/features/accounting/backend/corrective-document-pdf";
import {
  getCorrectiveDocumentPresentation,
  getCorrectiveDocumentSettlementSentence,
} from "@/features/accounting/corrective-document-presentation";
import { workspaceDefaultFromAddress } from "@/shared/backend/config/email.config";
import { extractPdfText } from "@/shared/testing/pdf-text.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { InvoiceRepository } from "./invoice.repository";
import { InvoiceCancellationRepository } from "./invoice-cancellation.repository";
import { InvoiceCancellationService } from "./invoice-cancellation.service";
import { makeInvoiceCancellationTestKit } from "./invoice-cancellation.test-utils";
import { InvoiceCancellationNotices } from "./invoice-cancellation-notices";
import { InvoiceEmailDeliveryService } from "./invoice-email-delivery.service";

const testDatabase = await createWorkspacePostgresSuiteDatabase(
  "corrective_dates_and_refunds"
);
afterAll(() => testDatabase?.close());

const kit = testDatabase ? makeInvoiceCancellationTestKit(testDatabase) : null;
const requireKit = () => requireTestDatabase(kit);

const pragueTimeZone = workspaceSiteConstants.location.timeZone;

describe.skipIf(!testDatabase)(
  "corrective document refund dates and staff event dates on disposable Postgres",
  () => {
    const getDb = () => requireTestDatabase(testDatabase);

    const makeEmailMailbox = () => {
      const sent: EmailMessage[] = [];
      const layer = Layer.mergeAll(
        Layer.succeed(EmailServiceTag, {
          send: (message: EmailMessage) =>
            Effect.sync(() => {
              sent.push(message);
              return {
                id: EmailDeliveryIdSchema.make(`email-${sent.length}`),
                status: "sent" as const,
                provider: "test",
                timestamp: new Date(),
              };
            }),
          sendBatch: () => Effect.die("unused"),
        }),
        Layer.succeed(EmailConfigTag, {
          provider: "console",
          defaultFrom: {
            email: workspaceDefaultFromAddress,
            name: "Deskohub Workspace",
          },
        })
      );
      return { sent, layer };
    };

    const makeServiceLayer = (mailbox = makeEmailMailbox()) => {
      const base = requireKit().layer();
      const notices = InvoiceCancellationNotices.Default.pipe(
        Layer.provide(Layer.mergeAll(base, mailbox.layer))
      );
      return Layer.mergeAll(
        base,
        notices,
        InvoiceCancellationService.Default.pipe(
          Layer.provide(Layer.mergeAll(base, notices))
        ),
        PaymentRefundRepository.Default.pipe(Layer.provide(getDb().layer))
      );
    };

    test("freezes refundedAt at issuance when already refunded, keeps email and PDF consistent, and never mutates on later refunds", async () => {
      const actor = await requireKit().makeActor("refunded-before-after");
      const { db } = getDb();

      // 1. Refunded BEFORE full cancellation: payment attempt already refunded in full.
      const beforePaid = await requireKit().issueReservationInvoice();
      const refundInstant = Temporal.Instant.from("2026-11-10T14:30:00Z");
      const [attemptBefore] = await Effect.runPromise(
        db
          .select({ amountValue: paymentAttempts.amountValue })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, beforePaid.paymentAttemptId))
      );
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: attemptBefore?.amountValue ?? 0,
            refundedAt: refundInstant,
            soleRefundAmountValue: attemptBefore?.amountValue ?? 0,
            soleRefundedAt: refundInstant,
          })
          .where(eq(paymentAttempts.id, beforePaid.paymentAttemptId))
      );
      // Mark original invoice sent so customer notice email is also sent.
      await requireKit().run(
        requireKit().acceptInvoiceEmail(beforePaid.invoice.id, "customer")
      );

      const mailbox = makeEmailMailbox();
      const serviceLayer = makeServiceLayer(mailbox);

      // Cancel the already-refunded invoice standalone (reservation already cancelled).
      await Effect.runPromise(
        db
          .update((await import("@/db/schema")).workspaceReservations)
          .set({ reservationState: "cancelled" })
          .where(
            eq(
              (await import("@/db/schema")).workspaceReservations.id,
              beforePaid.reservation.id
            )
          )
      );
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: beforePaid.invoice.id,
            actor,
            confirmedCustomerNotice: true,
          })
        ).pipe(Effect.provide(serviceLayer))
      );

      const refundedDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(beforePaid.invoice.id)
        )
      );
      assert(refundedDoc);
      expect(refundedDoc.settlement).toBe("refund_due");
      expect(
        refundedDoc.refundedAt
          ? Temporal.Instant.from(refundedDoc.refundedAt).toString()
          : undefined
      ).toBe(refundInstant.toString());

      // PDF settlement includes the refunded sentence; header has only issue date + cause (never refund date).
      const refundedPresentation =
        getCorrectiveDocumentPresentation(refundedDoc);
      expect(refundedPresentation.factColumns[1]).toHaveLength(2);
      const pdfBytes = (
        await Effect.runPromise(renderCorrectiveDocumentPdfFile(refundedDoc))
      ).bytes;
      const pdfText = (await extractPdfText(pdfBytes)).text;
      expect(pdfText).toContain(
        refundedPresentation.settlement.replace(/\s/gu, " ")
      );

      // Customer email includes the exact same already-refunded settlement sentence.
      const customerEmail = mailbox.sent.find(
        (msg) => msg.metadata?.audience === "customer"
      );
      expect(customerEmail).toBeDefined();
      expect(customerEmail?.text ?? "").toContain(
        refundedPresentation.settlement
      );

      // 2. Refunded AFTER full cancellation: not refunded at issuance; later refund never changes the note.
      const afterPaid = await requireKit().issueReservationInvoice();
      const { workspaceReservations } = await import("@/db/schema");
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ reservationState: "cancelled" })
          .where(eq(workspaceReservations.id, afterPaid.reservation.id))
      );
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: afterPaid.invoice.id,
            actor,
            confirmedCustomerNotice: false,
          })
        ).pipe(Effect.provide(serviceLayer))
      );

      const unrefundedDocBefore = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(afterPaid.invoice.id)
        )
      );
      expect(unrefundedDocBefore?.settlement).toBe("refund_due");
      expect(unrefundedDocBefore?.refundedAt).toBeUndefined();

      // Now complete the refund AFTER issuance.
      const [attemptAfter] = await Effect.runPromise(
        db
          .select({ amountValue: paymentAttempts.amountValue })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, afterPaid.paymentAttemptId))
      );
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: attemptAfter?.amountValue ?? 0,
            refundedAt: Temporal.Instant.from("2026-11-20T12:00:00Z"),
          })
          .where(eq(paymentAttempts.id, afterPaid.paymentAttemptId))
      );

      const unrefundedDocAfter = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(afterPaid.invoice.id)
        )
      );
      assert(unrefundedDocAfter);
      expect(unrefundedDocAfter.refundedAt).toBeUndefined();
      expect(
        getCorrectiveDocumentSettlementSentence(unrefundedDocAfter)
      ).not.toBe(refundedPresentation.settlement);

      // DB immutability trigger blocks updating corrective_documents.refunded_at directly.
      let updateFailed = false;
      try {
        await requireKit().query(
          "update corrective_documents set refunded_at = now() where cancelled_invoice_id = $1",
          [afterPaid.invoice.id]
        );
      } catch {
        updateFailed = true;
      }
      expect(updateFailed).toBe(true);
    });

    test("handles partial refunds, twice-credited invoices, and partial-credit immutability trigger accurately", async () => {
      const actor = await requireKit().makeActor("partial-twice-credited");
      const { db } = getDb();
      const serviceLayer = makeServiceLayer();

      // Pass invoice of 3500.00 CZK (350_000 minor units).
      const { id: passInvoiceId, orderId } =
        await requireKit().issuePassInvoice({
          product: "entry-pack",
          status: "active",
          validFrom: "2026-11-01",
          validUntil: "2027-01-31",
        });
      const [attempt] = await Effect.runPromise(
        db
          .select({ id: paymentAttempts.id })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.orderId, orderId))
      );
      assert(attempt);
      const attemptId = attempt.id;

      // Record a single finished provider partial refund of 1000.00 CZK on 2026-11-10.
      const firstRefundAt = Temporal.Instant.from("2026-11-10T10:00:00Z");
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: 100_000,
            refundedAt: firstRefundAt,
            soleRefundAmountValue: 100_000,
            soleRefundedAt: firstRefundAt,
          })
          .where(eq(paymentAttempts.id, attemptId))
      );

      // Plain true partial credit case: single finished provider refund exactly equals 1000.00 and no prior corrective doc exists.
      const firstCredit = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: passInvoiceId,
            amount: "1000.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const firstDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(firstCredit.partialCredit.id)
        )
      );
      expect(
        firstDoc?.refundedAt
          ? Temporal.Instant.from(firstDoc.refundedAt).toString()
          : undefined
      ).toBe(firstRefundAt.toString());

      // 2nd credit note for 500.00 on the same payment attempt -> another corrective doc already exists -> no refundedAt.
      const secondCredit = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: passInvoiceId,
            amount: "500.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const secondDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(secondCredit.partialCredit.id)
        )
      );
      expect(secondDoc?.settlement).toBe("refund_due");
      expect(secondDoc?.refundedAt).toBeUndefined();

      // Completing a second refund up to 3500.00 CZK on 2026-11-15 clears sole-refund proof:
      const fullRefundAt = Temporal.Instant.from("2026-11-15T15:00:00Z");
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundTargetValue: null,
            refundedAmountValue: 350_000,
            refundedAt: fullRefundAt,
            soleRefundAmountValue: null,
            soleRefundedAt: null,
          })
          .where(eq(paymentAttempts.id, attemptId))
      );

      // 2nd credit note stays immutable (no refundedAt).
      const secondDocAfter = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(secondCredit.partialCredit.id)
        )
      );
      expect(secondDocAfter?.refundedAt).toBeUndefined();

      // Full cancellation for the remaining 2000.00 -> multiple refunds & prior corrective docs exist -> no refundedAt.
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: passInvoiceId,
            actor,
            confirmedCustomerNotice: false,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const finalCancelDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(passInvoiceId)
        )
      );
      expect(finalCancelDoc?.total).toBe("-2000");
      expect(finalCancelDoc?.refundedAt).toBeUndefined();

      // DB immutability trigger on invoice_partial_credits rejects mutating refunded_at even when detaching actor_account_id.
      let partialUpdateFailed = false;
      try {
        await requireKit().query(
          "update invoice_partial_credits set actor_account_id = null, refunded_at = now() where id = $1",
          [secondCredit.partialCredit.id]
        );
      } catch {
        partialUpdateFailed = true;
      }
      expect(partialUpdateFailed).toBe(true);
    });

    test("never invents a refund date for unpaid, issued-paid, or staff-marked-paid manual invoices", async () => {
      const actor = await requireKit().makeActor("manual-no-refund");
      const serviceLayer = makeServiceLayer();

      const unpaidManual = await requireKit().issueManualInvoice(
        actor,
        undefined,
        { payment: { status: "due", date: "2099-01-15" } }
      );
      const markedPaidManual = await requireKit().issueManualInvoice(
        actor,
        undefined,
        { payment: { status: "due", date: "2099-01-15" } }
      );
      const issuedPaidManual = await requireKit().issueManualInvoice(actor);

      // Staff marks `markedPaidManual` as paid via invoice_payments.
      const today = temporalInstantToPlainDate({
        instant: Temporal.Now.instant(),
        timeZone: pragueTimeZone,
      }).toString();
      await requireKit().run(
        Effect.flatMap(InvoiceRepository, (repo) =>
          repo.recordPayment({
            invoiceId: markedPaidManual.id,
            paidOn: plainDateStringSchema.make(today),
            actor,
          })
        )
      );

      for (const inv of [unpaidManual, markedPaidManual, issuedPaidManual]) {
        await Effect.runPromise(
          Effect.flatMap(InvoiceCancellationService, (svc) =>
            svc.cancelStandalone({
              invoiceId: inv.id,
              actor,
              confirmedCustomerNotice: false,
            })
          ).pipe(Effect.provide(serviceLayer))
        );
      }

      const unpaidDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(unpaidManual.id)
        )
      );
      const markedPaidDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(markedPaidManual.id)
        )
      );
      const issuedPaidDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(issuedPaidManual.id)
        )
      );

      expect(unpaidDoc?.settlement).toBe("nothing_due");
      expect(unpaidDoc?.refundedAt).toBeUndefined();
      expect(markedPaidDoc?.settlement).toBe("refund_due");
      expect(markedPaidDoc?.refundedAt).toBeUndefined();
      expect(issuedPaidDoc?.settlement).toBe("refund_due");
      expect(issuedPaidDoc?.refundedAt).toBeUndefined();
    });

    test("supports optional staff eventDate in Prague time, enforces bounds on both cancel and partial credit, and preserves withdrawal submittedAt", async () => {
      const actor = await requireKit().makeActor("staff-event-date");
      const serviceLayer = makeServiceLayer();

      const invoice = await requireKit().issueManualInvoice(actor);
      const todayPrague = temporalInstantToPlainDate({
        instant: Temporal.Now.instant(),
        timeZone: pragueTimeZone,
      });
      // Backdate invoice issued_at to 10 days ago (so we can test an earlier valid eventDate and an out-of-range earlier date).
      // Drop/bypass immutability? Invoices are immutable! Instead test with today and tomorrow/yesterday using an invoice issued right now,
      // AND verify with a year-end synthetic timestamp in `makeCorrectiveDocument` + repository validation!
      // Wait: we can test `event_date_in_future` and `event_date_before_invoice` directly against the freshly issued invoice!
      const tomorrow = plainDateStringSchema.make(
        todayPrague.add({ days: 1 }).toString()
      );
      const yesterday = plainDateStringSchema.make(
        todayPrague.subtract({ days: 1 }).toString()
      );
      const todayStr = plainDateStringSchema.make(todayPrague.toString());

      // Future date rejected on partial credit and full cancel
      const futureCreditExit = await Effect.runPromiseExit(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "100.00",
            actor,
            confirmedCustomerNotice: false,
            eventDate: tomorrow,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      expect(Exit.isFailure(futureCreditExit)).toBe(true);
      if (Exit.isFailure(futureCreditExit)) {
        const failure = futureCreditExit.cause.reasons[0];
        expect(
          failure?._tag === "Fail" &&
            failure.error instanceof InvoiceCancellationError &&
            failure.error.code
        ).toBe("event_date_in_future");
      }

      const futureCancelExit = await Effect.runPromiseExit(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: invoice.id,
            actor,
            confirmedCustomerNotice: false,
            eventDate: tomorrow,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      expect(Exit.isFailure(futureCancelExit)).toBe(true);
      if (Exit.isFailure(futureCancelExit)) {
        const failure = futureCancelExit.cause.reasons[0];
        expect(
          failure?._tag === "Fail" &&
            failure.error instanceof InvoiceCancellationError &&
            failure.error.code
        ).toBe("event_date_in_future");
      }

      // Date before invoice's Prague issue date rejected on both partial credit and full cancel
      const beforeCreditExit = await Effect.runPromiseExit(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "100.00",
            actor,
            confirmedCustomerNotice: false,
            eventDate: yesterday,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      expect(Exit.isFailure(beforeCreditExit)).toBe(true);
      if (Exit.isFailure(beforeCreditExit)) {
        const failure = beforeCreditExit.cause.reasons[0];
        expect(
          failure?._tag === "Fail" &&
            failure.error instanceof InvoiceCancellationError &&
            failure.error.code
        ).toBe("event_date_before_invoice");
      }

      const beforeCancelExit = await Effect.runPromiseExit(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: invoice.id,
            actor,
            confirmedCustomerNotice: false,
            eventDate: yesterday,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      expect(Exit.isFailure(beforeCancelExit)).toBe(true);
      if (Exit.isFailure(beforeCancelExit)) {
        const failure = beforeCancelExit.cause.reasons[0];
        expect(
          failure?._tag === "Fail" &&
            failure.error instanceof InvoiceCancellationError &&
            failure.error.code
        ).toBe("event_date_before_invoice");
      }

      // Valid eventDate (today) succeeds on partial credit and full cancel and stores Prague midnight as eventAt
      const expectedMidnight = Temporal.PlainDate.from(todayStr)
        .toZonedDateTime({ timeZone: pragueTimeZone })
        .toInstant();
      const partialRes = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "100.00",
            actor,
            confirmedCustomerNotice: false,
            eventDate: todayStr,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const partialDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(partialRes.partialCredit.id)
        )
      );
      expect(
        partialDoc?.eventAt
          ? Temporal.Instant.from(partialDoc.eventAt).toString()
          : undefined
      ).toBe(expectedMidnight.toString());

      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: invoice.id,
            actor,
            confirmedCustomerNotice: false,
            eventDate: todayStr,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const cancelDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(invoice.id)
        )
      );
      expect(
        cancelDoc?.eventAt
          ? Temporal.Instant.from(cancelDoc.eventAt).toString()
          : undefined
      ).toBe(expectedMidnight.toString());

      // Customer withdrawal keeps withdrawal.submittedAt even when earlier than invoice.issuedAt (cannot be overridden by staff)
      const withdrawalBooking = await requireKit().issueReservationInvoice();
      const { accountId } = await Effect.runPromise(
        workspaceFixtures(getDb().db).account("withdrawal-keeps-date")
      );
      const submittedAt = Temporal.Instant.from("2026-12-30T23:15:00Z"); // 2026-12-31 00:15 CET
      const [insertedWithdrawal] = await Effect.runPromise(
        getDb()
          .db.insert(contractWithdrawals)
          .values({
            contractKind: "reservation",
            contractId: withdrawalBooking.reservation.id,
            customerAccountId: accountId,
            locale: "en-US",
            contractLabel: "Synthetic reservation",
            statementName: "Synthetic Withdrawal Customer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: 34_000,
            refundAmountValue: 34_000,
            amountExponent: 2,
            currency: "CZK",
            refundUnit: null,
            refundUnstartedUnits: null,
            refundTotalUnits: null,
          })
          .returning({ id: contractWithdrawals.id })
      );
      assert(insertedWithdrawal);
      const withdrawalId = insertedWithdrawal.id;
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.reconcileForWithdrawal({
            reservationId: withdrawalBooking.reservation.id,
            withdrawalId,
            accountId,
            refundAmount: { value: 34_000, exponent: 2 },
            isFullWithdrawal: true,
            submittedAt,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const withdrawalDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(withdrawalBooking.invoice.id)
        )
      );
      expect(
        withdrawalDoc?.eventAt
          ? Temporal.Instant.from(withdrawalDoc.eventAt).toString()
          : undefined
      ).toBe(submittedAt.toString());

      // Invalid eventDate on live-reservation invoice cancellation fails BEFORE touching Dotypos/reservation cancellation
      const liveBooking = await requireKit().issueReservationInvoice();
      let reservationCancelCalled = false;
      const adminServiceLayer = InvoiceAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            serviceLayer,
            InvoiceEmailDeliveryService.Default.pipe(
              Layer.provide(
                Layer.mergeAll(serviceLayer, makeEmailMailbox().layer)
              )
            ),
            ManualInvoiceCreationRequests.Default.pipe(
              Layer.provide(serviceLayer)
            ),
            Layer.mock(DotyposService, {}),
            Layer.mock(ReservationAdministrationService, {
              cancel: () => {
                reservationCancelCalled = true;
                return Effect.die(
                  "must not cancel reservation on invalid eventDate"
                );
              },
            })
          )
        )
      );
      const liveInvalidExit = await Effect.runPromiseExit(
        Effect.flatMap(InvoiceAdministrationService, (svc) =>
          svc.cancel({
            invoiceId: liveBooking.invoice.id,
            actor,
            confirmedCustomerNotice: false,
            eventDate: tomorrow,
            reservation: { sendCancellationEmail: false },
          })
        ).pipe(Effect.provide(adminServiceLayer))
      );
      expect(Exit.isFailure(liveInvalidExit)).toBe(true);
      expect(reservationCancelCalled).toBe(false);
    });

    test("maintains strict rolling-deploy compatibility across 042f80fa06, #2300, and current readers and writers", async () => {
      const actor = await requireKit().makeActor("compat-3way");
      const { db } = getDb();
      const serviceLayer = makeServiceLayer();

      const { id: fullPassInvoiceId, orderId: fullOrderId } =
        await requireKit().issuePassInvoice({
          product: "entry-pack",
          status: "active",
          validFrom: "2026-11-01",
          validUntil: "2027-01-31",
        });
      const { id: partialPassInvoiceId, orderId: partialOrderId } =
        await requireKit().issuePassInvoice({
          product: "entry-pack",
          status: "active",
          validFrom: "2026-11-01",
          validUntil: "2027-01-31",
        });
      const [fullAttempt] = await Effect.runPromise(
        db
          .select({ id: paymentAttempts.id })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.orderId, fullOrderId))
      );
      const [partialAttempt] = await Effect.runPromise(
        db
          .select({ id: paymentAttempts.id })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.orderId, partialOrderId))
      );
      const refundAt = Temporal.Instant.from("2026-11-12T12:00:00Z");
      assert(fullAttempt);
      assert(partialAttempt);
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: 350_000,
            refundedAt: refundAt,
            soleRefundAmountValue: 350_000,
            soleRefundedAt: refundAt,
          })
          .where(eq(paymentAttempts.id, fullAttempt.id))
      );
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: 100_000,
            refundedAt: refundAt,
            soleRefundAmountValue: 100_000,
            soleRefundedAt: refundAt,
          })
          .where(eq(paymentAttempts.id, partialAttempt.id))
      );

      const todayStr = plainDateStringSchema.make(
        temporalInstantToPlainDate({
          instant: Temporal.Now.instant(),
          timeZone: pragueTimeZone,
        }).toString()
      );
      const partialRes = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: partialPassInvoiceId,
            amount: "1000.00",
            actor,
            confirmedCustomerNotice: false,
            eventDate: todayStr,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: fullPassInvoiceId,
            actor,
            confirmedCustomerNotice: false,
            eventDate: todayStr,
          })
        ).pipe(Effect.provide(serviceLayer))
      );

      // 1. Raw encrypted_document in DB:
      // - corrective_documents.encrypted_document passes 042f80fa06 strict legacyCorrectiveDocumentSchema!
      // - invoice_partial_credits.encrypted_document passes #2300 strict storedPartialCreditDocumentSchema!
      const secret = "synthetic corrective document secret!";
      const [rawFull] = await requireKit().query<{ decrypted: string }>(
        "select pgp_sym_decrypt(encrypted_document, $2) as decrypted from corrective_documents where cancelled_invoice_id = $1",
        [fullPassInvoiceId, secret]
      );
      assert(rawFull);
      const decodedFullLegacy = await Effect.runPromise(
        Schema.decodeUnknownEffect(legacyCorrectiveDocumentSchema, {
          onExcessProperty: "error",
        })(JSON.parse(rawFull.decrypted))
      );
      expect("refundedAt" in decodedFullLegacy).toBe(false);
      expect("eventAt" in decodedFullLegacy).toBe(false);

      const [rawPartial] = await requireKit().query<{ decrypted: string }>(
        "select pgp_sym_decrypt(encrypted_document, $2) as decrypted from invoice_partial_credits where id = $1",
        [partialRes.partialCredit.id, secret]
      );
      assert(rawPartial);
      const decodedPartial2300 = await Effect.runPromise(
        Schema.decodeUnknownEffect(storedPartialCreditDocumentSchema, {
          onExcessProperty: "error",
        })(JSON.parse(rawPartial.decrypted))
      );
      expect("refundedAt" in decodedPartial2300).toBe(false);

      // 2. CustomerInvoicesRpcs 3-tier header negotiation:
      const [fullInvRow] = await Effect.runPromise(
        db
          .select({ dotyposCustomerId: invoices.dotyposCustomerId })
          .from(invoices)
          .where(eq(invoices.id, fullPassInvoiceId))
      );
      const [partialInvRow] = await Effect.runPromise(
        db
          .select({ dotyposCustomerId: invoices.dotyposCustomerId })
          .from(invoices)
          .where(eq(invoices.id, partialPassInvoiceId))
      );
      assert(fullInvRow);
      assert(partialInvRow);
      const { accountId: fullAccountId } = await Effect.runPromise(
        workspaceFixtures(db).account("compat-rpc-3way-full")
      );
      const { accountId: partialAccountId } = await Effect.runPromise(
        workspaceFixtures(db).account("compat-rpc-3way-partial")
      );
      await Effect.runPromise(
        db
          .update(customerAccounts)
          .set({
            dotyposCustomerId: DotyposCustomerIdSchema.make(
              fullInvRow.dotyposCustomerId
            ),
          })
          .where(eq(customerAccounts.id, fullAccountId))
      );
      await Effect.runPromise(
        db
          .update(customerAccounts)
          .set({
            dotyposCustomerId: DotyposCustomerIdSchema.make(
              partialInvRow.dotyposCustomerId
            ),
          })
          .where(eq(customerAccounts.id, partialAccountId))
      );

      const compatEmail = testEmailAddress("compat-3way");
      const rpcCaller = {
        correlationId: randomUUID(),
        locale: "en-US" as const,
        clientAddress: Option.none(),
        userAgent: Option.none(),
        cookie: "better-auth.session_token=synthetic-compat-3way-token",
      };
      const makeSessionLayers = (forAccountId: typeof fullAccountId) => {
        const sessionAuthorityLayer = Layer.succeed(WorkspaceSessionAuthority, {
          getSession: async () => ({
            session: { createdAt: new Date() },
            user: {
              id: forAccountId,
              email: compatEmail,
              emailVerified: true,
              name: "Synthetic Compat Customer",
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          }),
        });
        const fakeCallerLayer = Layer.succeed(CallerContext, (effect) =>
          effect.pipe(
            Effect.provideService(Caller, {
              ...rpcCaller,
              session: Result.succeed(
                Option.some({
                  customer: {
                    accountId: forAccountId,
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
        return { sessionAuthorityLayer, fakeCallerLayer };
      };
      const rpcKeyConfig = ConfigProvider.layer(
        ConfigProvider.fromEnvRecord({
          ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "K202611",
          ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_K202611: secret,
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

      const callRpcFor = <A, E>(
        forAccountId: typeof fullAccountId,
        runClient: (
          client: Effect.Success<
            ReturnType<typeof RpcTest.makeClient<typeof CustomerInvoicesRpcs>>
          >
        ) => Effect.Effect<A, E>
      ) => {
        const { sessionAuthorityLayer, fakeCallerLayer } =
          makeSessionLayers(forAccountId);
        return RpcTest.makeClient(CustomerInvoicesRpcs).pipe(
          Effect.flatMap(runClient),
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
                  requireKit().layer(),
                  sessionAuthorityLayer,
                  rpcKeyConfig,
                  WorkspaceDatabaseAdvisoryLock.makeLayer(getDb().databasePool),
                  CustomerAccountLinkRepository.Default.pipe(
                    Layer.provide(getDb().layer)
                  ),
                  Layer.mock(ReviewAccounts, {
                    isReviewAccount: () => Effect.succeed(false),
                  })
                )
              )
            )
          )
        );
      };

      const callRpc = (headers?: Record<string, string>) => {
        const opts = headers ? { headers } : undefined;
        return Effect.zip(
          callRpcFor(fullAccountId, (client) =>
            client["CustomerInvoices.correctiveDocument"](
              { invoiceId: fullPassInvoiceId },
              opts
            )
          ),
          callRpcFor(partialAccountId, (client) =>
            client["CustomerInvoices.partialCreditDocument"](
              {
                invoiceId: partialPassInvoiceId,
                creditNoteId: partialRes.partialCredit.id,
              },
              opts
            )
          )
        ).pipe(Effect.map(([full, partial]) => ({ full, partial })));
      };

      // Tier 1: 042f80fa06 website (no headers) -> strict legacy shape
      const tier042 = await Effect.runPromise(callRpc(undefined));
      await Effect.runPromise(
        Schema.decodeUnknownEffect(legacyCorrectiveDocumentSchema, {
          onExcessProperty: "error",
        })(tier042.full)
      );

      // Tier 2: #2300 website (extended header only, no refunded-at header) -> strict #2300 shape (no refundedAt)
      const tier2300 = await Effect.runPromise(
        callRpc({
          [customerInvoiceRecordFormatHeader]:
            extendedCustomerInvoiceRecordFormat,
        })
      );
      const decFull2300 = await Effect.runPromise(
        Schema.decodeUnknownEffect(storedPartialCreditDocumentSchema, {
          onExcessProperty: "error",
        })(tier2300.full)
      );
      const decPartial2300 = await Effect.runPromise(
        Schema.decodeUnknownEffect(storedPartialCreditDocumentSchema, {
          onExcessProperty: "error",
        })(tier2300.partial)
      );
      expect("refundedAt" in decFull2300).toBe(false);
      expect("refundedAt" in decPartial2300).toBe(false);
      expect(decFull2300.eventAt).toBeDefined();
      expect(decPartial2300.eventAt).toBeDefined();

      // Tier 3: New website (both headers) -> full shape WITH refundedAt
      const tierNew = await Effect.runPromise(
        callRpc({
          [customerInvoiceRecordFormatHeader]:
            extendedCustomerInvoiceRecordFormat,
          [correctiveDocumentFormatHeader]: refundedAtCorrectiveDocumentFormat,
        })
      );
      const decFullNew = await Effect.runPromise(
        Schema.decodeUnknownEffect(correctiveDocumentSchema, {
          onExcessProperty: "error",
        })(tierNew.full)
      );
      const decPartialNew = await Effect.runPromise(
        Schema.decodeUnknownEffect(correctiveDocumentSchema, {
          onExcessProperty: "error",
        })(tierNew.partial)
      );
      expect(
        decFullNew.refundedAt
          ? Temporal.Instant.from(decFullNew.refundedAt).toString()
          : undefined
      ).toBe(refundAt.toString());
      expect(
        decPartialNew.refundedAt
          ? Temporal.Instant.from(decPartialNew.refundedAt).toString()
          : undefined
      ).toBe(refundAt.toString());

      // Reverse: New website reading old (#2300 and 042f80fa06) replies cleanly
      const newReading042 = await Effect.runPromise(
        Schema.decodeUnknownEffect(correctiveDocumentSchema, {
          onExcessProperty: "error",
        })(tier042.full)
      );
      expect(newReading042.refundedAt).toBeUndefined();
      const newReading2300 = await Effect.runPromise(
        Schema.decodeUnknownEffect(correctiveDocumentSchema, {
          onExcessProperty: "error",
        })(tier2300.partial)
      );
      expect(newReading2300.refundedAt).toBeUndefined();

      // Old document row (null refunded_at and null event_at) read cleanly by new code
      const oldManual = await requireKit().issueManualInvoice(actor);
      await requireKit().run(
        requireKit().cancel({ invoiceId: oldManual.id, actor })
      );
      const readOld = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(oldManual.id)
        )
      );
      expect(readOld?.eventAt).toBeUndefined();
      expect(readOld?.refundedAt).toBeUndefined();
    });

    test("regression: two partial refunds on one payment attempt never stamp the second refund date on the first partial credit note", async () => {
      const actor = await requireKit().makeActor("reg-two-refunds");
      const { db } = getDb();
      const serviceLayer = Layer.mergeAll(
        makeServiceLayer(),
        PaymentRefundRepository.Default.pipe(Layer.provide(getDb().layer))
      );

      const { id: passInvoiceId, orderId } =
        await requireKit().issuePassInvoice({
          product: "entry-pack",
          status: "active",
          validFrom: "2026-11-01",
          validUntil: "2027-01-31",
        });
      const [attempt] = await Effect.runPromise(
        db
          .select({ id: paymentAttempts.id })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.orderId, orderId))
      );
      assert(attempt);

      const refund1At = Temporal.Instant.from("2026-12-10T10:00:00Z");
      const refund2At = Temporal.Instant.from("2026-12-20T15:00:00Z");

      await Effect.runPromise(
        Effect.flatMap(PaymentRefundRepository, (repo) =>
          repo.recordRefund({
            id: attempt.id,
            refundedAmountValue: 100_000,
            refundedAt: refund1At,
            recordedAt: refund1At,
            soleProviderRefund: true,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      await Effect.runPromise(
        Effect.flatMap(PaymentRefundRepository, (repo) =>
          repo.recordRefund({
            id: attempt.id,
            refundedAmountValue: 150_000,
            refundedAt: refund2At,
            recordedAt: refund2At,
            soleProviderRefund: true,
          })
        ).pipe(Effect.provide(serviceLayer))
      );

      const credit1 = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: passInvoiceId,
            amount: "1000.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const doc1 = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(credit1.partialCredit.id)
        )
      );
      assert(doc1);
      expect(doc1.refundedAt).toBeUndefined();
    });

    test("regression: earlier uncredited partial refund never stamps a pre-withdrawal refund date on a later customer withdrawal credit note", async () => {
      const { db } = getDb();
      const serviceLayer = Layer.mergeAll(
        makeServiceLayer(),
        PaymentRefundRepository.Default.pipe(Layer.provide(getDb().layer))
      );

      const { id: passInvoiceId, orderId } =
        await requireKit().issuePassInvoice({
          product: "entry-pack",
          status: "active",
          validFrom: "2026-11-01",
          validUntil: "2027-01-31",
        });
      const [attempt] = await Effect.runPromise(
        db
          .select({ id: paymentAttempts.id })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.orderId, orderId))
      );
      assert(attempt);

      const earlierRefundAt = Temporal.Instant.from("2026-12-10T10:00:00Z");
      await Effect.runPromise(
        Effect.flatMap(PaymentRefundRepository, (repo) =>
          repo.recordRefund({
            id: attempt.id,
            refundedAmountValue: 100_000,
            refundedAt: earlierRefundAt,
            recordedAt: earlierRefundAt,
            soleProviderRefund: true,
          })
        ).pipe(Effect.provide(serviceLayer))
      );

      const { accountId } = await Effect.runPromise(
        workspaceFixtures(db).account("reg-withdrawal-prior-refund")
      );
      const submittedAt = Temporal.Instant.from("2026-12-20T12:00:00Z");
      const [withdrawal] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "entry-pack",
            contractId: orderId,
            customerAccountId: accountId,
            locale: "en-US",
            contractLabel: "Synthetic Entry pack",
            statementName: "Synthetic Customer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: 350_000,
            refundAmountValue: 70_000,
            amountExponent: 2,
            currency: "CZK",
            refundUnit: "entry",
            refundUnstartedUnits: 2,
            refundTotalUnits: 10,
          })
          .returning({ id: contractWithdrawals.id })
      );
      assert(withdrawal);

      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.reconcileForPassWithdrawal({
            orderId,
            withdrawalId: withdrawal.id,
            accountId,
            refundAmount: { value: 70_000, exponent: 2 },
            isFullWithdrawal: false,
            submittedAt,
          })
        ).pipe(Effect.provide(serviceLayer))
      );

      const partialIds = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.listPartialCreditIdsForInvoice(passInvoiceId)
        )
      );
      expect(partialIds).toHaveLength(1);
      const firstPartialId = partialIds[0];
      assert(firstPartialId);
      const doc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(firstPartialId)
        )
      );
      assert(doc);
      expect(doc.refundedAt).toBeUndefined();
    });

    test("regression: restored reservation replacement invoice never reuses the prior invoice's refund on the same payment attempt", async () => {
      const actor = await requireKit().makeActor("reg-restored-replacement");
      const { db } = getDb();
      const serviceLayer = makeServiceLayer();

      const issued = await requireKit().issueReservationInvoice();
      const refundAt = Temporal.Instant.from("2026-12-10T10:00:00Z");
      const [attempt] = await Effect.runPromise(
        db
          .select({ amountValue: paymentAttempts.amountValue })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, issued.paymentAttemptId))
      );
      assert(attempt);

      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: attempt.amountValue,
            refundedAt: refundAt,
            soleRefundAmountValue: attempt.amountValue,
            soleRefundedAt: refundAt,
          })
          .where(eq(paymentAttempts.id, issued.paymentAttemptId))
      );
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ reservationState: "cancelled" })
          .where(eq(workspaceReservations.id, issued.reservation.id))
      );
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: issued.invoice.id,
            actor,
            confirmedCustomerNotice: false,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const creditNote1 = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(issued.invoice.id)
        )
      );
      assert(creditNote1?.refundedAt);
      expect(Temporal.Instant.from(creditNote1.refundedAt).toString()).toBe(
        refundAt.toString()
      );

      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ reservationState: "confirmed" })
          .where(eq(workspaceReservations.id, issued.reservation.id))
      );
      const issuedReplacement = await requireKit().run(
        Effect.flatMap(InvoiceRepository, (repo) =>
          repo.issue({
            paymentAttemptId: issued.paymentAttemptId,
            buyer: issued.invoice.document.buyer,
          })
        )
      );
      const replacement = issuedReplacement.invoice;

      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({ reservationState: "cancelled" })
          .where(eq(workspaceReservations.id, issued.reservation.id))
      );
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: replacement.id,
            actor,
            confirmedCustomerNotice: false,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const creditNote2 = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(replacement.id)
        )
      );
      assert(creditNote2);
      expect(creditNote2.refundedAt).toBeUndefined();
    });

    test("regression: retries with same requestId or already-cancelled invoice answer consistently for any eventDate", async () => {
      const actor = await requireKit().makeActor("reg-retry-event-date");
      const serviceLayer = makeServiceLayer();

      const invoice = await requireKit().issueManualInvoice(actor);
      const todayPrague = temporalInstantToPlainDate({
        instant: Temporal.Now.instant(),
        timeZone: pragueTimeZone,
      });
      const todayStr = plainDateStringSchema.make(todayPrague.toString());
      const yesterdayStr = plainDateStringSchema.make(
        todayPrague.subtract({ days: 1 }).toString()
      );
      const tomorrowStr = plainDateStringSchema.make(
        todayPrague.add({ days: 1 }).toString()
      );
      const reqId = randomUUID();

      const first = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "100.00",
            actor,
            confirmedCustomerNotice: false,
            eventDate: todayStr,
            requestId: reqId,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      expect(first.outcome).toBe("credited");

      const retryBefore = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "100.00",
            actor,
            confirmedCustomerNotice: false,
            eventDate: yesterdayStr,
            requestId: reqId,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      expect(retryBefore.outcome).toBe("already_credited");

      const retryFuture = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: invoice.id,
            amount: "100.00",
            actor,
            confirmedCustomerNotice: false,
            eventDate: tomorrowStr,
            requestId: reqId,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      expect(retryFuture.outcome).toBe("already_credited");
      expect(retryFuture.partialCredit.id).toBe(first.partialCredit.id);

      const cancelled = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: invoice.id,
            actor,
            confirmedCustomerNotice: false,
            eventDate: todayStr,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      expect(cancelled.outcome).toBe("cancelled");

      const retryCancelBefore = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: invoice.id,
            actor,
            confirmedCustomerNotice: false,
            eventDate: yesterdayStr,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const retryCancelFuture = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: invoice.id,
            actor,
            confirmedCustomerNotice: false,
            eventDate: tomorrowStr,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      expect(retryCancelBefore.outcome).toBe("already_cancelled");
      expect(retryCancelFuture.outcome).toBe("already_cancelled");
    });

    test("omits refundedAt whenever any provenance or matching condition fails, and records it for a matching post-withdrawal provider refund", async () => {
      const actor = await requireKit().makeActor("strict-conditions-pg");
      const { db } = getDb();
      const serviceLayer = makeServiceLayer();
      const refundAt = Temporal.Instant.from("2026-12-15T12:00:00Z");

      const issuePassWithAttempt = async () => {
        const issued = await requireKit().issuePassInvoice({
          product: "entry-pack",
          status: "active",
          validFrom: "2026-11-01",
          validUntil: "2027-01-31",
        });
        const [attempt] = await Effect.runPromise(
          db
            .select({ id: paymentAttempts.id })
            .from(paymentAttempts)
            .where(eq(paymentAttempts.orderId, issued.orderId))
        );
        assert(attempt);
        return { ...issued, attemptId: attempt.id };
      };

      // A. refund_state = 'required' (unfinished refund) -> omitted
      const unfinished = await issuePassWithAttempt();
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "required",
            refundTargetValue: 200_000,
            refundedAmountValue: 100_000,
            refundedAt: refundAt,
            soleRefundAmountValue: 100_000,
            soleRefundedAt: refundAt,
          })
          .where(eq(paymentAttempts.id, unfinished.attemptId))
      );
      const unfinishedCredit = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: unfinished.id,
            amount: "1000.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const unfinishedDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(unfinishedCredit.partialCredit.id)
        )
      );
      expect(unfinishedDoc?.refundedAt).toBeUndefined();

      // B. Poll fallback / non-sole refund (soleProviderRefund: false leaves sole columns null) -> omitted
      const pollFallback = await issuePassWithAttempt();
      await Effect.runPromise(
        Effect.flatMap(PaymentRefundRepository, (repo) =>
          repo.recordRefund({
            id: pollFallback.attemptId,
            refundedAmountValue: 350_000,
            refundedAt: refundAt,
            recordedAt: refundAt,
            soleProviderRefund: false,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: pollFallback.id,
            actor,
            confirmedCustomerNotice: false,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const pollFallbackDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(pollFallback.id)
        )
      );
      expect(pollFallbackDoc?.refundedAt).toBeUndefined();

      // C. Pre-migration / Fio manual row (null sole-refund columns) -> omitted
      const unknownProvenance = await issuePassWithAttempt();
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: 350_000,
            refundedAt: refundAt,
            soleRefundAmountValue: null,
            soleRefundedAt: null,
          })
          .where(eq(paymentAttempts.id, unknownProvenance.attemptId))
      );
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.cancelStandalone({
            invoiceId: unknownProvenance.id,
            actor,
            confirmedCustomerNotice: false,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const unknownDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(unknownProvenance.id)
        )
      );
      expect(unknownDoc?.refundedAt).toBeUndefined();

      // D. Single provider refund amount > credited amount (not exact equality) -> omitted
      const largerRefund = await issuePassWithAttempt();
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: 150_000,
            refundedAt: refundAt,
            soleRefundAmountValue: 150_000,
            soleRefundedAt: refundAt,
          })
          .where(eq(paymentAttempts.id, largerRefund.attemptId))
      );
      const smallerCredit = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: largerRefund.id,
            amount: "1000.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const smallerCreditDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(smallerCredit.partialCredit.id)
        )
      );
      expect(smallerCreditDoc?.refundedAt).toBeUndefined();

      // E. Customer withdrawal whose single exact provider refund occurred AFTER withdrawal submission -> stamped!
      const matchingWithdrawal = await issuePassWithAttempt();
      const submittedAt = Temporal.Instant.from("2026-12-15T10:00:00Z");
      const postWithdrawalRefundAt = Temporal.Instant.from(
        "2026-12-15T11:30:00Z"
      );
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: 70_000,
            refundedAt: postWithdrawalRefundAt,
            soleRefundAmountValue: 70_000,
            soleRefundedAt: postWithdrawalRefundAt,
          })
          .where(eq(paymentAttempts.id, matchingWithdrawal.attemptId))
      );
      const { accountId } = await Effect.runPromise(
        workspaceFixtures(db).account("matching-post-withdrawal-refund")
      );
      const [withdrawal] = await Effect.runPromise(
        db
          .insert(contractWithdrawals)
          .values({
            contractKind: "entry-pack",
            contractId: matchingWithdrawal.orderId,
            customerAccountId: accountId,
            locale: "en-US",
            contractLabel: "Synthetic Entry pack",
            statementName: "Synthetic Customer",
            submittedAt,
            periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
            paidAmountValue: 350_000,
            refundAmountValue: 70_000,
            amountExponent: 2,
            currency: "CZK",
            refundUnit: "entry",
            refundUnstartedUnits: 2,
            refundTotalUnits: 10,
          })
          .returning({ id: contractWithdrawals.id })
      );
      assert(withdrawal);
      await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.reconcileForPassWithdrawal({
            orderId: matchingWithdrawal.orderId,
            withdrawalId: withdrawal.id,
            accountId,
            refundAmount: { value: 70_000, exponent: 2 },
            isFullWithdrawal: false,
            submittedAt,
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const wdPartialIds = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.listPartialCreditIdsForInvoice(matchingWithdrawal.id)
        )
      );
      expect(wdPartialIds).toHaveLength(1);
      const wdId = wdPartialIds[0];
      assert(wdId);
      const wdDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(wdId)
        )
      );
      assert(wdDoc?.refundedAt);
      expect(Temporal.Instant.from(wdDoc.refundedAt).toString()).toBe(
        postWithdrawalRefundAt.toString()
      );
    });

    test("regression: previous-release refund writes through both .set() paths invalidate sole-refund proof even after later reconciliation", async () => {
      const actor = await requireKit().makeActor("r2-previous-release-writes");
      const { db } = getDb();
      const serviceLayer = makeServiceLayer();

      const refund1At = Temporal.Instant.from("2026-12-10T10:00:00Z");
      const refund2At = Temporal.Instant.from("2026-12-20T15:00:00Z");
      const refund3At = Temporal.Instant.from("2026-12-22T09:00:00Z");

      const issuePassWithAttempt = async () => {
        const issued = await requireKit().issuePassInvoice({
          product: "entry-pack",
          status: "active",
          validFrom: "2026-11-01",
          validUntil: "2027-01-31",
        });
        const [attempt] = await Effect.runPromise(
          db
            .select({ id: paymentAttempts.id })
            .from(paymentAttempts)
            .where(eq(paymentAttempts.orderId, issued.orderId))
        );
        assert(attempt);
        return { ...issued, attemptId: attempt.id };
      };

      // Path 1: current writer records sole Refund #1 (1000.00 CZK), then previous release
      // writes Refund #2 (1500.00 CZK) through its settled `.set()` without touching sole columns.
      const settledPath = await issuePassWithAttempt();
      expect(
        await Effect.runPromise(
          Effect.flatMap(PaymentRefundRepository, (repo) =>
            repo.recordRefund({
              id: settledPath.attemptId,
              refundedAmountValue: 100_000,
              refundedAt: refund1At,
              recordedAt: refund1At,
              soleProviderRefund: true,
            })
          ).pipe(Effect.provide(serviceLayer))
        )
      ).toBe("recorded");

      // Exact columns updated by the previous release's settled `.set()` path:
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: 150_000,
            refundedAt: refund2At,
            updatedAt: refund2At,
          })
          .where(eq(paymentAttempts.id, settledPath.attemptId))
      );

      // Later reconciliation on the current release returns "unchanged":
      expect(
        await Effect.runPromise(
          Effect.flatMap(PaymentRefundRepository, (repo) =>
            repo.recordRefund({
              id: settledPath.attemptId,
              refundedAmountValue: 150_000,
              refundedAt: refund2At,
              recordedAt: refund2At,
              soleProviderRefund: false,
            })
          ).pipe(Effect.provide(serviceLayer))
        )
      ).toBe("unchanged");

      // Issuing a 1500.00 CZK credit note must NOT stamp refundedAt because the sole proof names 1000.00 / Dec 10:
      const settledCredit = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: settledPath.id,
            amount: "1500.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const settledDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(settledCredit.partialCredit.id)
        )
      );
      assert(settledDoc);
      expect(settledDoc.refundedAt).toBeUndefined();

      // Path 2: previous release writes through its `below_target` (`required`) `.set()` path,
      // and then settles via its settled `.set()` path without touching sole columns.
      const progressedByOld = await issuePassWithAttempt();
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "required",
            refundTargetValue: 200_000,
          })
          .where(eq(paymentAttempts.id, progressedByOld.attemptId))
      );
      expect(
        await Effect.runPromise(
          Effect.flatMap(PaymentRefundRepository, (repo) =>
            repo.recordRefund({
              id: progressedByOld.attemptId,
              refundedAmountValue: 100_000,
              refundedAt: refund1At,
              recordedAt: refund1At,
              soleProviderRefund: true,
            })
          ).pipe(Effect.provide(serviceLayer))
        )
      ).toBe("below_target");

      // Previous release updates partial progress without touching sole columns:
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundedAmountValue: 150_000,
            refundedAt: refund2At,
            updatedAt: refund2At,
          })
          .where(eq(paymentAttempts.id, progressedByOld.attemptId))
      );
      // Previous release finishes the refund without touching sole columns:
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "refunded",
            refundedAmountValue: 200_000,
            refundedAt: refund3At,
            updatedAt: refund3At,
          })
          .where(eq(paymentAttempts.id, progressedByOld.attemptId))
      );
      expect(
        await Effect.runPromise(
          Effect.flatMap(PaymentRefundRepository, (repo) =>
            repo.recordRefund({
              id: progressedByOld.attemptId,
              refundedAmountValue: 200_000,
              refundedAt: refund3At,
              recordedAt: refund3At,
              soleProviderRefund: false,
            })
          ).pipe(Effect.provide(serviceLayer))
        )
      ).toBe("unchanged");

      const progressedCredit = await Effect.runPromise(
        Effect.flatMap(InvoiceCancellationService, (svc) =>
          svc.creditStandalone({
            invoiceId: progressedByOld.id,
            amount: "2000.00",
            actor,
            confirmedCustomerNotice: false,
            requestId: randomUUID(),
          })
        ).pipe(Effect.provide(serviceLayer))
      );
      const progressedDoc = await requireKit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(progressedCredit.partialCredit.id)
        )
      );
      assert(progressedDoc);
      expect(progressedDoc.refundedAt).toBeUndefined();

      // Path 2b: after previous release's `below_target` write, current writer settles a larger total -> clears sole proof to null:
      const progressedThenNew = await issuePassWithAttempt();
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundState: "required",
            refundTargetValue: 200_000,
          })
          .where(eq(paymentAttempts.id, progressedThenNew.attemptId))
      );
      await Effect.runPromise(
        db
          .update(paymentAttempts)
          .set({
            refundedAmountValue: 100_000,
            refundedAt: refund1At,
            updatedAt: refund1At,
          })
          .where(eq(paymentAttempts.id, progressedThenNew.attemptId))
      );
      expect(
        await Effect.runPromise(
          Effect.flatMap(PaymentRefundRepository, (repo) =>
            repo.recordRefund({
              id: progressedThenNew.attemptId,
              refundedAmountValue: 200_000,
              refundedAt: refund2At,
              recordedAt: refund2At,
              soleProviderRefund: true,
            })
          ).pipe(Effect.provide(serviceLayer))
        )
      ).toBe("recorded");
      const [clearedRow] = await Effect.runPromise(
        db
          .select({
            soleRefundAmountValue: paymentAttempts.soleRefundAmountValue,
            soleRefundedAt: paymentAttempts.soleRefundedAt,
          })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, progressedThenNew.attemptId))
      );
      expect(clearedRow).toEqual({
        soleRefundAmountValue: null,
        soleRefundedAt: null,
      });
    });
  }
);
