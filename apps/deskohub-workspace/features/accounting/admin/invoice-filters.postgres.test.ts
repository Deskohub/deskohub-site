import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { Effect, Layer } from "effect";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { makeInvoiceCancellationTestKit } from "../backend/invoice-cancellation.test-utils";
import { InvoiceEmailDeliveryService } from "../backend/invoice-email-delivery.service";
import {
  type InvoiceAdministrationListQuery,
  InvoiceAdministrationService,
} from "./invoice-administration.service";
import { liveInvoiceCancellationFakes } from "./invoice-administration.service.test-utils";
import { ManualInvoiceCreationRequests } from "./manual-invoice-creation-requests.service";

const testDatabase =
  await createWorkspacePostgresSuiteDatabase("invoice_filters");
afterAll(() => testDatabase?.close());

describe.skipIf(!testDatabase)("filtering the invoice list", () => {
  test("narrows by number, record, payment and delivery, before it pages", async () => {
    const kit = makeInvoiceCancellationTestKit(
      requireTestDatabase(testDatabase)
    );
    const actor = await kit.makeActor("invoice-filters");
    const settled = await kit.issueManualInvoice(actor);
    const due = await kit.issueManualInvoice(actor, undefined, {
      payment: { status: "due", date: "2099-02-01" },
    });
    const booked = await kit.issueReservationInvoice();
    const pass = await kit.issuePassInvoice({
      product: "entry-pack",
      status: "active",
      validFrom: "2099-01-01",
      validUntil: "2099-04-01",
    });
    for (const audience of ["customer", "internal"] as const) {
      await kit.run(kit.acceptInvoiceEmail(booked.invoice.id, audience));
    }

    const readPage = async (query: InvoiceAdministrationListQuery) => {
      const page = await Effect.runPromise(
        Effect.flatMap(InvoiceAdministrationService, (invoices) =>
          invoices.listWithUnreadable(query)
        ).pipe(
          Effect.provide(
            InvoiceAdministrationService.Default.pipe(
              Layer.provide(
                Layer.mergeAll(
                  kit.layer(),
                  Layer.mock(DotyposService, {}),
                  Layer.mock(InvoiceEmailDeliveryService, {}),
                  Layer.mock(ManualInvoiceCreationRequests, {}),
                  liveInvoiceCancellationFakes
                )
              )
            )
          )
        )
      );
      expect(page.filtersApplied).toBe(true);
      return page;
    };
    const list = async (query: InvoiceAdministrationListQuery) => {
      const page = await readPage(query);
      expect(page.total).toBe(page.items.length);
      return page.items.map(({ id }) => String(id)).toSorted();
    };
    const ids = (...invoices: readonly string[]) =>
      invoices.map(String).toSorted();

    expect(await list({})).toEqual(
      ids(settled.id, due.id, booked.invoice.id, pass.id)
    );
    expect(await list({ number: due.invoiceNumber.toLowerCase() })).toEqual(
      ids(due.id)
    );
    expect(await list({ number: due.invoiceNumber.slice(-4) })).toEqual(
      ids(due.id)
    );
    const [, year, sequence] =
      due.invoiceNumber.match(/(\d{4})-0*(\d+)$/) ?? [];
    expect(await list({ number: `${year}-${sequence}` })).toEqual(ids(due.id));
    expect(await list({ customerId: settled.dotyposCustomerId })).toEqual(
      ids(settled.id)
    );
    expect(await list({ reservationId: booked.reservation.id })).toEqual(
      ids(booked.invoice.id)
    );
    expect(await list({ passId: pass.orderId })).toEqual(ids(pass.id));
    expect(await list({ payment: "issued" })).toEqual(ids(due.id));
    expect(await list({ delivery: "sent" })).toEqual(ids(booked.invoice.id));
    expect(
      await list({
        customerId: due.dotyposCustomerId,
        payment: "paid",
      })
    ).toEqual([]);

    // A filtered list pages over all its matches, and over nothing else.
    const paid = [settled.invoiceNumber, booked.invoice.invoiceNumber];
    for (let index = 0; index < 30; index++) {
      paid.push((await kit.issueManualInvoice(actor)).invoiceNumber);
    }
    const query = {
      payment: "paid",
      sort: "invoiceNumber",
      direction: "desc",
    } as const;
    const [first, second] = [
      await readPage(query),
      await readPage({ ...query, page: 2 }),
    ];
    const numbers = [...first.items, ...second.items].map(({ invoiceNumber }) =>
      String(invoiceNumber)
    );
    expect(second.items.length).toBeGreaterThan(0);
    expect(first.total).toBe(numbers.length);
    expect(numbers).toEqual(numbers.toSorted().toReversed());
    expect(numbers).toEqual(expect.arrayContaining(paid.map(String)));
    expect(numbers).not.toContain(String(due.invoiceNumber));
  });
});
