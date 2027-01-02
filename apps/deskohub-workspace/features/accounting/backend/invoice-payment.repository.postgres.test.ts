import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { listAccountExportInvoiceDocuments } from "@deskohub/workspace-backend/features/account/backend/account-export-invoice-documents";
import { getInvoicePaymentRequest } from "@deskohub/workspace-backend/features/accounting/backend/invoice-payment-qr";
import { renderInvoicePdf } from "@deskohub/workspace-backend/features/accounting/backend/invoice-pdf";
import { remainingInvoiceAmount } from "@deskohub/workspace-domain/features/accounting/partial-refund-credit-note-policy";
import { Effect } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import type { AdministrationActor } from "@/features/administrators/administration-source";
import { extractPdfText } from "@/shared/testing/pdf-text.test-utils";
import { waitForPostgresLockWaiter } from "@/shared/testing/workspace-postgres-lock-waiters.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { type InvoiceId, invoiceIdSchema } from "../manual-invoice";
import { InvoiceRepository } from "./invoice.repository";
import { InvoiceCancellationRepository } from "./invoice-cancellation.repository";
import { makeInvoiceCancellationTestKit } from "./invoice-cancellation.test-utils";

// Payments pin their invoices, which suites sharing the configured database
// delete, so the suite owns its database.
const testDatabase =
  await createWorkspacePostgresSuiteDatabase("invoice_payment");
afterAll(() => testDatabase?.close());

// The kit only touches the database when a test calls it.
const testKit = testDatabase
  ? makeInvoiceCancellationTestKit(testDatabase)
  : null;

const due = { payment: { status: "due", date: "2026-08-15" } } as const;
const paidOn = "2026-08-20";

describe.skipIf(!testDatabase)(
  "InvoiceRepository.recordPayment on disposable Postgres",
  () => {
    const kit = () => requireTestDatabase(testKit);

    const record = (
      invoiceId: InvoiceId,
      actor: AdministrationActor,
      date = paidOn
    ) =>
      Effect.flatMap(InvoiceRepository, (invoices) =>
        invoices.recordPayment({
          invoiceId,
          paidOn: plainDateStringSchema.make(date),
          actor,
        })
      );
    const readPayments = (invoiceId: InvoiceId) =>
      kit().query(
        `select paid_on::text, actor_account_id, actor_account_email, source
         from invoice_payments where invoice_id = $1`,
        [invoiceId]
      );

    test("records one payment and who recorded it, and replays the same date", async () => {
      const actor = await kit().makeActor("payment-once");
      const other = await kit().makeActor("payment-replay");
      const invoice = await kit().issueManualInvoice(actor, undefined, due);
      expect(invoice.recordedPayment).toBeNull();

      const first = await kit().run(record(invoice.id, actor));
      const replay = await kit().run(record(invoice.id, other));
      const conflict = await kit().run(
        record(invoice.id, actor, "2026-08-21").pipe(Effect.flip)
      );

      expect(first).toMatchObject({ changed: true, payment: { paidOn } });
      expect(replay).toMatchObject({ changed: false, payment: { paidOn } });
      expect(conflict).toMatchObject({ code: "already_paid" });
      expect(await readPayments(invoice.id)).toEqual([
        {
          paid_on: paidOn,
          actor_account_id: actor.administrator.accountId,
          actor_account_email: actor.administrator.email,
          source: "dhw-cli",
        },
      ]);
      const reread = await kit().run(
        Effect.flatMap(InvoiceRepository, (invoices) =>
          invoices.findById(invoice.id)
        )
      );
      expect(reread?.recordedPayment).toMatchObject({ paidOn });
      expect(reread?.document).toEqual(invoice.document);
    });

    test("records one payment when two administrators record different dates at once", async () => {
      const actor = await kit().makeActor("payment-race");
      const invoice = await kit().issueManualInvoice(actor, undefined, due);

      const results = await Promise.all(
        [paidOn, "2026-08-21"].map((date) =>
          kit().run(record(invoice.id, actor, date).pipe(Effect.result))
        )
      );

      expect(results.map(({ _tag }) => _tag).toSorted()).toEqual([
        "Failure",
        "Success",
      ]);
      expect(await readPayments(invoice.id)).toHaveLength(1);
    });

    test("refuses invoices that owe nothing, future dates and unknown invoices", async () => {
      const actor = await kit().makeActor("payment-refusals");
      const issuedAsPaid = await kit().issueManualInvoice(actor);
      const zeroTotal = await kit().issueManualInvoice(actor, undefined, {
        ...due,
        lines: [
          { description: "Synthetic rental", price: "100" },
          { description: "Synthetic discount", price: "-100" },
        ],
      });
      const unpaid = await kit().issueManualInvoice(actor, undefined, due);
      const refusal = (invoiceId: InvoiceId, date?: string) =>
        kit().run(record(invoiceId, actor, date).pipe(Effect.flip));

      expect(await refusal(issuedAsPaid.id)).toMatchObject({
        code: "already_paid",
      });
      expect(await refusal(zeroTotal.id)).toMatchObject({
        code: "payment_not_requested",
      });
      expect(await refusal(unpaid.id, "2099-01-01")).toMatchObject({
        code: "payment_date_in_future",
      });
      expect(
        await refusal(invoiceIdSchema.make(crypto.randomUUID()))
      ).toMatchObject({
        code: "not_found",
      });
      expect(await readPayments(unpaid.id)).toEqual([]);
    });

    test("waits for a cancellation in progress, then refuses the cancelled invoice", async () => {
      const actor = await kit().makeActor("payment-cancellation");
      const invoice = await kit().issueManualInvoice(actor, undefined, due);
      const paused = Promise.withResolvers<void>();
      const resumed = Promise.withResolvers<void>();
      kit().pauseBeforeActiveKey(() => {
        kit().pauseBeforeActiveKey(undefined);
        paused.resolve();
        return resumed.promise;
      });

      const cancellation = kit().run(
        kit().cancel({ invoiceId: invoice.id, actor })
      );
      await paused.promise;
      const payment = kit().run(record(invoice.id, actor).pipe(Effect.flip));
      await waitForPostgresLockWaiter(requireTestDatabase(testDatabase).pool, {
        condition: "locktype = 'transactionid'",
        description: "the payment waiting for the cancellation",
      }).finally(() => resumed.resolve());

      await cancellation;
      expect(await payment).toMatchObject({ code: "cancelled" });
      expect(await readPayments(invoice.id)).toEqual([]);
    });

    test("owes a refund when an invoice recorded as paid is cancelled", async () => {
      const actor = await kit().makeActor("payment-refund");
      const invoice = await kit().issueManualInvoice(actor, undefined, due);
      await kit().run(record(invoice.id, actor));

      await kit().run(kit().cancel({ invoiceId: invoice.id, actor }));

      const corrective = await kit().run(
        Effect.flatMap(InvoiceCancellationRepository, (cancellations) =>
          cancellations.loadCorrectiveDocument(invoice.id)
        )
      );
      expect(corrective?.settlement).toBe("refund_due");
    });

    test("keeps the actor's email but detaches the deleted account", async () => {
      const actor = await kit().makeActor("payment-actor-deleted");
      const invoice = await kit().issueManualInvoice(actor, undefined, due);
      await kit().run(record(invoice.id, actor));

      await requireTestDatabase(testDatabase).pool.query(
        'delete from auth."user" where id = $1',
        [actor.administrator.accountId]
      );

      expect(await readPayments(invoice.id)).toMatchObject([
        {
          actor_account_id: null,
          actor_account_email: actor.administrator.email,
        },
      ]);
    });

    const recordPartialCredit = (
      invoiceId: InvoiceId,
      creditedAmount: string,
      actor: AdministrationActor
    ) =>
      Effect.gen(function* () {
        const { transaction } = yield* WorkspaceDatabase;
        const cancellations = yield* InvoiceCancellationRepository;
        return yield* transaction(
          cancellations.recordPartialCredit({
            invoiceId,
            creditedAmount,
            cause: "partial_credit",
            actor,
            confirmedCustomerNotice: false,
            requestId: crypto.randomUUID(),
          })
        );
      });

    test("credits an invoice marked paid in several steps, then cancels its remaining balance with refunds due and exports all PDFs", async () => {
      const actor = await kit().makeActor("payment-then-credits");
      const invoice = await kit().issueManualInvoice(actor, undefined, due);
      await kit().run(record(invoice.id, actor));

      const firstCredit = await kit().run(
        recordPartialCredit(invoice.id, "300.00", actor)
      );
      const secondCredit = await kit().run(
        recordPartialCredit(invoice.id, "200.00", actor)
      );

      const firstDoc = await kit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(firstCredit.record.id)
        )
      );
      const secondDoc = await kit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(secondCredit.record.id)
        )
      );
      expect(firstDoc).toMatchObject({
        total: "-300",
        settlement: "refund_due",
      });
      expect(secondDoc).toMatchObject({
        total: "-200",
        settlement: "refund_due",
      });

      const beforeCancel = await kit().run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      expect(beforeCancel?.partialCredits).toHaveLength(2);
      expect(
        remainingInvoiceAmount({
          invoiceTotal: "1000.00",
          alreadyCredited: "500.00",
        })
      ).toBe("500.00");

      await kit().run(kit().cancel({ invoiceId: invoice.id, actor }));
      const cancelDoc = await kit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(invoice.id)
        )
      );
      expect(cancelDoc).toMatchObject({
        total: "-500",
        settlement: "refund_due",
        priorCorrectiveDocumentNumbers: [
          firstCredit.record.documentNumber,
          secondCredit.record.documentNumber,
        ],
      });

      const reloaded = await kit().run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      if (!(reloaded && cancelDoc)) {
        throw new Error("Expected reloaded invoice and corrective document");
      }
      expect(reloaded.recordedPayment).toEqual({ paidOn });
      expect(
        await Effect.runPromise(
          getInvoicePaymentRequest(
            reloaded.document,
            reloaded.recordedPayment,
            reloaded.partialCredits
          )
        )
      ).toBeNull();
      const invoicePdfText = (
        await extractPdfText(
          await Effect.runPromise(
            renderInvoicePdf(
              reloaded.document,
              reloaded.recordedPayment,
              reloaded.partialCredits
            )
          )
        )
      ).text.replace(/\s/gu, " ");
      expect(invoicePdfText).toContain("UHRAZENO");
      expect(invoicePdfText).toContain("1 000 Kč");
      expect(invoicePdfText).toContain(firstCredit.record.documentNumber);
      expect(invoicePdfText).toContain(secondCredit.record.documentNumber);
      expect(invoicePdfText).toContain("Celkem uhrazeno 500 Kč");
      expect(invoicePdfText).not.toContain("Platební údaje");

      const exported = await kit().run(
        Effect.gen(function* () {
          const invoices = yield* InvoiceRepository;
          const cancellations = yield* InvoiceCancellationRepository;
          return yield* listAccountExportInvoiceDocuments({
            listInvoices: invoices.listBoundedForCustomer,
            loadCorrectiveDocument: cancellations.loadCorrectiveDocument,
            loadPartialCreditDocument: cancellations.loadPartialCreditDocument,
          })({
            dotyposCustomerId: DotyposCustomerIdSchema.make(
              reloaded.dotyposCustomerId
            ),
            limit: 100,
            maxBytes: 10 * 1024 * 1024,
          });
        })
      );
      expect(exported.map((doc) => doc.fileName)).toEqual([
        `${reloaded.invoiceNumber}.pdf`,
        `${firstCredit.record.documentNumber}.pdf`,
        `${secondCredit.record.documentNumber}.pdf`,
        `${cancelDoc.documentNumber}.pdf`,
      ]);
      const exportedInvoice = exported[0];
      if (!exportedInvoice) {
        throw new Error("Expected exported invoice PDF");
      }
      const exportedInvoiceText = (
        await extractPdfText(Buffer.from(exportedInvoice.bytes))
      ).text.replace(/\s/gu, " ");
      expect(exportedInvoiceText).toContain("UHRAZENO");
      expect(exportedInvoiceText).toContain("Celkem uhrazeno 500 Kč");
      expect(exportedInvoiceText).not.toContain("Platební údaje");
    });

    test("lets staff mark an unpaid partially credited invoice as paid, keeping earlier credit nothing_due and refunding later ones", async () => {
      const actor = await kit().makeActor("credit-then-payment");
      const invoice = await kit().issueManualInvoice(actor, undefined, due);

      const beforePayment = await kit().run(
        recordPartialCredit(invoice.id, "300.00", actor)
      );
      const beforeDoc = await kit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(beforePayment.record.id)
        )
      );
      expect(beforeDoc).toMatchObject({
        total: "-300",
        settlement: "nothing_due",
      });

      const unpaidReloaded = await kit().run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      if (!unpaidReloaded) throw new Error("Expected unpaid invoice");
      const paymentRequest = await Effect.runPromise(
        getInvoicePaymentRequest(
          unpaidReloaded.document,
          unpaidReloaded.recordedPayment,
          unpaidReloaded.partialCredits
        )
      );
      expect(paymentRequest?.amount).toBe("700.00");
      expect(paymentRequest?.qrPayload).toContain("*AM:700.00*");
      const unpaidPdfText = (
        await extractPdfText(
          await Effect.runPromise(
            renderInvoicePdf(
              unpaidReloaded.document,
              unpaidReloaded.recordedPayment,
              unpaidReloaded.partialCredits
            )
          )
        )
      ).text.replace(/\s/gu, " ");
      expect(unpaidPdfText).toContain("1 000 Kč");
      expect(unpaidPdfText).toContain(beforePayment.record.documentNumber);
      expect(unpaidPdfText).toContain("Celkem k úhradě 700 Kč");
      expect(unpaidPdfText).toContain("Částka: 700 Kč");

      const marked = await kit().run(record(invoice.id, actor));
      expect(marked).toMatchObject({ changed: true, payment: { paidOn } });

      const paidReloaded = await kit().run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      if (!paidReloaded) throw new Error("Expected paid invoice");
      expect(
        await Effect.runPromise(
          getInvoicePaymentRequest(
            paidReloaded.document,
            paidReloaded.recordedPayment,
            paidReloaded.partialCredits
          )
        )
      ).toBeNull();
      const paidPdfText = (
        await extractPdfText(
          await Effect.runPromise(
            renderInvoicePdf(
              paidReloaded.document,
              paidReloaded.recordedPayment,
              paidReloaded.partialCredits
            )
          )
        )
      ).text.replace(/\s/gu, " ");
      expect(paidPdfText).toContain("UHRAZENO");
      expect(paidPdfText).toContain("Celkem uhrazeno 700 Kč");
      expect(paidPdfText).not.toContain("Celkem uhrazeno 1 000 Kč");
      expect(paidPdfText).not.toContain("Platební údaje");

      const afterPayment = await kit().run(
        recordPartialCredit(invoice.id, "200.00", actor)
      );
      const afterDoc = await kit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(afterPayment.record.id)
        )
      );
      expect(afterDoc).toMatchObject({
        total: "-200",
        settlement: "refund_due",
      });

      await kit().run(kit().cancel({ invoiceId: invoice.id, actor }));
      const cancelDoc = await kit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadCorrectiveDocument(invoice.id)
        )
      );
      expect(cancelDoc).toMatchObject({
        total: "-500",
        settlement: "refund_due",
        priorCorrectiveDocumentNumbers: [
          beforePayment.record.documentNumber,
          afterPayment.record.documentNumber,
        ],
      });
      // The partial credit issued before payment stays immutable as nothing_due.
      const rereadBeforeDoc = await kit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(beforePayment.record.id)
        )
      );
      expect(rereadBeforeDoc?.settlement).toBe("nothing_due");
    });

    test("serializes recordPayment with a concurrent partial credit on the invoice row lock", async () => {
      const actor = await kit().makeActor("payment-partial-race");
      const invoice = await kit().issueManualInvoice(actor, undefined, due);

      const [paymentResult, creditResult] = await Promise.all([
        kit().run(record(invoice.id, actor)),
        kit().run(recordPartialCredit(invoice.id, "250.00", actor)),
      ]);

      expect(paymentResult).toMatchObject({
        changed: true,
        payment: { paidOn },
      });
      expect(creditResult.changed).toBe(true);
      const doc = await kit().run(
        Effect.flatMap(InvoiceCancellationRepository, (repo) =>
          repo.loadPartialCreditDocument(creditResult.record.id)
        )
      );
      expect(["refund_due", "nothing_due"]).toContain(doc?.settlement);
      const reread = await kit().run(
        Effect.flatMap(InvoiceRepository, (repo) => repo.findById(invoice.id))
      );
      expect(reread?.recordedPayment).toEqual({ paidOn });
      expect(reread?.partialCredits).toHaveLength(1);
    });
  }
);
