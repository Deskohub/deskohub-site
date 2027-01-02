import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { Effect, Layer } from "effect";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { accountingSnapshotKeyIdSchema } from "../accounting-document-snapshot";
import type {
  AccountingSnapshotKey,
  IAccountingSnapshotKeyService,
} from "../backend/accounting-snapshot-key.service";
import { InvoiceArchiveRepository } from "../backend/invoice-archive.repository";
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

const readInvoices = (
  kit: ReturnType<typeof makeInvoiceCancellationTestKit>,
  query: InvoiceAdministrationListQuery,
  keys?: IAccountingSnapshotKeyService
) =>
  Effect.flatMap(InvoiceAdministrationService, (invoices) =>
    invoices.listWithUnreadable(query)
  ).pipe(
    Effect.provide(
      InvoiceAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(DotyposService, {}),
            Layer.mock(InvoiceEmailDeliveryService, {}),
            Layer.mock(ManualInvoiceCreationRequests, {}),
            liveInvoiceCancellationFakes,
            // Last, for the suite's stored cancellations and archives.
            kit.layer(keys)
          )
        )
      )
    )
  );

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
      const page = await Effect.runPromise(readInvoices(kit, query));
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

  test("opens only the documents a query needs, however many others there are", async () => {
    const kit = makeInvoiceCancellationTestKit(
      requireTestDatabase(testDatabase)
    );
    const actor = await kit.makeActor("invoice-documents");
    const readableKey = kit.testKey;
    const foreignKey: AccountingSnapshotKey = {
      id: accountingSnapshotKeyIdSchema.make("K209902"),
      secret: "synthetic foreign filter secret!",
    };
    const sealedUnder = (
      key: AccountingSnapshotKey
    ): IAccountingSnapshotKeyService => ({
      getActive: Effect.succeed(key),
      getById: () => Effect.succeed(key),
    });
    /** Reads a page and counts the documents it opened for it. */
    const open = async (query: InvoiceAdministrationListQuery) => {
      let opened = 0;
      const page = await Effect.runPromise(
        readInvoices(kit, query, {
          getActive: Effect.succeed(readableKey),
          // The foreign invoice's key has another secret here.
          getById: () =>
            Effect.sync(() => {
              opened++;
              return readableKey;
            }),
        })
      );
      return { opened, page, ids: page.items.map(({ id }) => String(id)) };
    };

    // One customer's invoices, oldest first: the last three are cancelled,
    // impossible to open, and archived.
    const customerId = `invoice-documents-${crypto.randomUUID()}`;
    const issue = async (key: AccountingSnapshotKey) => {
      const invoice = await kit.issueManualInvoice(actor, sealedUnder(key), {
        dotyposCustomerId: customerId,
      });
      // Invoices issued within the same millisecond have no newest one.
      while (Date.now() <= invoice.issuedAt.epochMilliseconds) {
        await Bun.sleep(1);
      }
      return invoice;
    };
    const own = [];
    for (let index = 0; index < 4; index++) own.push(await issue(readableKey));
    const cancelled = await issue(readableKey);
    const unreadable = await issue(foreignKey);
    const archived = await issue(readableKey);
    await kit.run(
      Effect.gen(function* () {
        yield* kit.cancel({ invoiceId: cancelled.id, actor });
        yield* kit.cancel({ invoiceId: archived.id, actor });
        const archives = yield* InvoiceArchiveRepository;
        yield* archives.archive({ invoiceId: archived.id, actor });
      }),
      sealedUnder(readableKey)
    );
    const booked = await kit.issueReservationInvoice();
    for (const audience of ["customer", "internal"] as const) {
      await kit.run(kit.acceptInvoiceEmail(booked.invoice.id, audience));
    }
    const listed = [...own, cancelled, unreadable].map(({ id }) => String(id));
    const newestFirst = listed.toReversed();

    const readAll = async () => ({
      newest: await open({
        customerId,
        newest: 5,
        sort: "issuedAt",
        direction: "desc",
      }),
      customer: await open({
        customerId,
        sort: "issuedAt",
        direction: "desc",
      }),
      booking: await open({ reservationId: booked.reservation.id }),
      number: await open({ number: unreadable.invoiceNumber }),
      delivery: await open({ customerId, delivery: "sent" }),
      unpaid: await open({
        reservationId: booked.reservation.id,
        payment: "issued",
      }),
      sent: await open({ delivery: "sent" }),
    });

    const before = await readAll();
    const plainBefore = await open({});
    for (let index = 0; index < 12; index++) {
      await kit.issueManualInvoice(actor, sealedUnder(readableKey));
    }
    const after = await readAll();
    const plain = await open({});

    expect(plain.opened).toBe(plainBefore.opened + 12);
    const costOf = (reads: typeof before) =>
      Object.entries(reads).map(([name, { ids, opened }]) => ({
        name,
        ids,
        opened,
      }));
    expect(costOf(after)).toEqual(costOf(before));

    expect(after.newest.ids).toEqual(newestFirst.slice(0, 5));
    expect(after.newest.page).toMatchObject({ total: 6, page: 1 });
    expect(after.newest.page.items[0]).toMatchObject({
      documentUnavailable: true,
    });
    expect(after.newest.opened).toBe(5);
    expect(after.customer.ids).toEqual(newestFirst);
    expect(after.customer.opened).toBe(6);
    expect(after.booking.opened).toBe(1);
    expect(after.number.opened).toBe(1);
    // None of the customer's emails was accepted, and the booking was paid.
    expect(after.delivery).toMatchObject({ opened: 0, ids: [] });
    expect(after.unpaid).toMatchObject({ opened: 0, ids: [] });
    expect(after.sent.ids).toContain(String(booked.invoice.id));
    expect(after.sent.opened).toBe(after.sent.page.total);

    // No filter, or any of them, opens more than the plain list.
    for (const query of [
      { payment: "paid" },
      { payment: "issued" },
      { payment: "overdue" },
      { delivery: "needs_attention" },
      { delivery: "sending" },
      { payment: "due" },
      { payment: "paid", newest: 5 },
    ] satisfies InvoiceAdministrationListQuery[]) {
      const filtered = await open(query);
      expect(filtered.opened).toBeLessThanOrEqual(plain.opened);
      expect(filtered.page.total).toBeLessThanOrEqual(plain.page.total);
    }

    // Every invoice that opens, the cancelled one too, is under exactly one
    // delivery filter.
    const perDelivery = [
      await open({ customerId, delivery: "needs_attention" }),
      await open({ customerId, delivery: "sending" }),
      await open({ customerId, delivery: "sent" }),
    ];
    expect(perDelivery.flatMap(({ ids }) => ids).toSorted()).toEqual(
      listed.filter((id) => id !== String(unreadable.id)).toSorted()
    );
  });
});
