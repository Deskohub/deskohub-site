import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { AdministrationActor } from "@/features/administrators/administration-source";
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
  }
);
