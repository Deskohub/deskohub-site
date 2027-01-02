import { describe, expect, test } from "bun:test";
import {
  AdministrationDotyposCustomerId,
  AdministrationInvoiceId,
} from "@deskohub/workspace-admin-api/identifiers";
import { AdministrationInvoiceCreateInput } from "@deskohub/workspace-admin-api/invoices";
import * as backend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import {
  CustomerAccountLinkRequired,
  CustomerInvoiceId,
  CustomerSessionRequired,
} from "@deskohub/workspace-customer-api";
import { invoiceIdSchema } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { Effect, Schema } from "effect";
import {
  administrationActions,
  invoiceCancellations,
  invoices,
} from "@/db/schema";
import { accountRoleGrants } from "@/db/schema/account-role-grants";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import { withInstalledCustomers } from "./preview-customer-pair.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "Manual invoices on paired Workspace installations",
  () => {
    test("only the issuing administrator's host can cancel and hide the invoice, and only its buyer can download the credit note", async () => {
      await withInstalledCustomers(
        backend,
        async ({
          one,
          two,
          firstSuite,
          secondSuite,
          firstCustomer,
          secondCustomer,
          firstBookingCustomerId,
          firstBystander,
          secondBystander,
          firstDotypos,
          secondDotypos,
          withFrontend,
        }) => {
          const { loadInstalledPage, runCheckoutAction, Navigation } =
            await import("./preview-checkout-page.test-utils");
          const {
            syntheticInvoiceAddress,
            assertPdfBytes,
            expectIndistinguishableNotFound,
            exportedInvoiceRow,
          } = await import("./preview-booking-invoice.test-utils");
          const { getCustomerInvoiceStatusLabel } = await import(
            "@/features/accounting/customer-invoice"
          );
          const pages = await import(
            "@/features/accounting/admin/page-data.server"
          );
          const actions = await import("@/features/accounting/admin/actions");
          const today = Temporal.Now.plainDateISO("Europe/Prague").toString();
          // Deliberately reuse both the Dotypos id and the invoice id on the sibling.
          const documentId = invoiceIdSchema.make(crypto.randomUUID());
          const visit = (
            application: typeof one,
            actor: typeof firstBystander,
            buyer: typeof firstCustomer,
            foreign: typeof secondCustomer,
            otherActor: typeof secondBystander
          ) =>
            withFrontend(application, ({ routes, origin }) =>
              Effect.gen(function* () {
                const first = application === one;
                const db = (first ? firstSuite : secondSuite).database.db;
                const sibling = (first ? secondSuite : firstSuite).database.db;
                const locale = first ? "en-US" : "cs-CZ";
                const directory = (first ? firstDotypos : secondDotypos)
                  .customers;
                const otherDirectory = (first ? secondDotypos : firstDotypos)
                  .customers;
                const contact = directory.get(firstBookingCustomerId);
                const other = otherDirectory.get(firstBookingCustomerId);
                if (!contact?.email || !other?.email)
                  throw new Error("Missing synthetic invoice contacts");
                const web = actor.web(routes);
                const owner = buyer.web(routes);
                const customer = buyer.app(routes.app, origin);
                const invoiceId = AdministrationInvoiceId.make(documentId);
                const description = first
                  ? "Synthetic desk A"
                  : "Synthetic desk B";
                const apiInvoiceId = CustomerInvoiceId.make(invoiceId);
                const address = {
                  ...syntheticInvoiceAddress,
                  line1: first ? "Synthetic 10" : "Synthetic 20",
                };
                const input = Schema.decodeUnknownSync(
                  AdministrationInvoiceCreateInput
                )({
                  invoiceId,
                  locale,
                  customer: {
                    kind: "existing",
                    customerId: AdministrationDotyposCustomerId.make(
                      firstBookingCustomerId
                    ),
                    details: {
                      kind: "person",
                      firstName: contact.firstName,
                      lastName: contact.lastName,
                      email: contact.email,
                      address,
                    },
                  },
                  serviceDate: today,
                  payment: { status: "paid", date: today },
                  currency: "CZK",
                  lines: [{ description, price: "100" }],
                });
                const page = <A>(read: () => Promise<A>) =>
                  loadInstalledPage(web, locale, read);
                const act = <A>(action: () => Promise<A>) =>
                  runCheckoutAction(web, locale, action, "/admin/invoices");
                const list = () =>
                  page(
                    () =>
                      pages.loadInvoiceAdministrationList(Promise.resolve({}))
                        .invoices
                  );
                const unavailable = (
                  visitor: typeof web,
                  read: () => Promise<unknown>,
                  signedOut = false
                ) =>
                  loadInstalledPage(visitor, locale, async () => {
                    const nav = await read().then(
                      () => undefined,
                      (cause: unknown) => {
                        if (!(cause instanceof Navigation)) throw cause;
                        return cause;
                      }
                    );
                    expect(nav).toBeInstanceOf(Navigation);
                    if (signedOut)
                      expect(nav?.location).toContain("/auth/sign-in");
                    else expect(nav?.location).toBeUndefined();
                  });
                const detail = () =>
                  pages.loadInvoiceAdministrationDetail(invoiceId);
                const adminPdf = () =>
                  pages.loadInvoiceAdministrationPdf(locale, invoiceId);
                const correct = () =>
                  pages.loadInvoiceAdministrationCorrectiveDocumentPdf(
                    locale,
                    invoiceId
                  );
                const records = (source: typeof db) =>
                  source.select({ id: invoices.id }).from(invoices);
                const cancellations = (source: typeof db) =>
                  source
                    .select({ id: invoiceCancellations.invoiceId })
                    .from(invoiceCancellations);
                const audit = (source: typeof db) =>
                  source
                    .select({
                      actor: administrationActions.actorAccountId,
                      operation: administrationActions.operation,
                      outcome: administrationActions.outcome,
                      cli: administrationActions.cliSessionId,
                      assistant: administrationActions.assistantConnectionId,
                    })
                    .from(administrationActions)
                    .orderBy(
                      administrationActions.startedAt,
                      administrationActions.id
                    );
                const before = yield* records(sibling);
                const priorCancellations = yield* cancellations(sibling);
                const priorActions = yield* audit(sibling);
                yield* db.insert(accountRoleGrants).values({
                  accountId: actor.accountId,
                  role: "administrator",
                });
                const defaults = yield* page(pages.loadInvoiceCreationPage);
                expect(
                  defaults.currencies.some(({ code }) => code === "CZK")
                ).toBe(true);
                yield* unavailable(owner, pages.loadInvoiceCreationPage);
                yield* unavailable(
                  routes.web(""),
                  pages.loadInvoiceCreationPage,
                  true
                );
                yield* unavailable(
                  otherActor.web(routes),
                  pages.loadInvoiceCreationPage,
                  true
                );
                const search = (query: string) =>
                  act(() =>
                    actions.searchAdministrationInvoiceCustomers({ query })
                  );
                const matches = yield* search(contact.email);
                expect(matches.data?.map((row) => row.id)).toEqual([
                  firstBookingCustomerId,
                ]);
                expect((yield* search(other.email)).data).toEqual([]);
                expect((yield* list()).total).toBe(0);
                // Exercise the real preview renderer, before any invoice exists.
                const future = Temporal.PlainDate.from(today)
                  .add({ days: 7 })
                  .toString();
                const draft = yield* act(() =>
                  actions.previewAdministrationInvoice({
                    ...input,
                    payment: { status: "due", date: future },
                  })
                );
                const encoded = draft.data?.dataUrl.split(",")[1];
                if (!encoded) throw new Error("Missing synthetic PDF");
                const draftText = yield* Effect.promise(() =>
                  assertPdfBytes(Buffer.from(encoded, "base64"), [description])
                );
                const payable =
                  workspaceSiteConstants.company.paymentAccounts.CZK;
                const checkNoPaymentInstructions = (text: string) => {
                  const contents = text.replaceAll(/\s/g, "");
                  for (const instruction of [
                    payable.iban,
                    payable.accountNumber,
                  ]) {
                    expect(
                      contents.includes(instruction.replaceAll(/\s/g, ""))
                    ).toBe(false);
                  }
                };
                checkNoPaymentInstructions(draftText);
                const preview = yield* act(() =>
                  actions.previewAdministrationInvoice(input)
                );
                expect(
                  preview.data?.dataUrl.startsWith(
                    "data:application/pdf;base64,JVBER"
                  )
                ).toBe(true);
                expect(yield* records(db)).toEqual([]);
                expect(directory.get(firstBookingCustomerId) === contact).toBe(
                  true
                );
                const order = first
                  ? input
                  : {
                      ...input,
                      payment: { status: "due" as const, date: future },
                    };
                const created = yield* act(() =>
                  actions.createAdministrationInvoice(order)
                );
                expect(created.data?.invoiceId).toBe(invoiceId);
                expect(
                  directory.get(firstBookingCustomerId)?.addressLine1 ===
                    address.line1
                ).toBe(true);
                expect(
                  directory.get(firstBookingCustomerId)?.phone === contact.phone
                ).toBe(true);
                expect(yield* records(db)).toEqual([{ id: documentId }]);
                const persisted = directory.get(firstBookingCustomerId);
                const duplicate = yield* act(() =>
                  actions.createAdministrationInvoice(order)
                );
                expect(duplicate.data?.invoiceId).toBe(invoiceId);
                expect(
                  directory.get(firstBookingCustomerId) === persisted
                ).toBe(true);
                expect(yield* records(db)).toEqual([{ id: documentId }]);
                if (!first) {
                  const dueDocument = yield* page(adminPdf);
                  const dueText = yield* Effect.promise(() =>
                    assertPdfBytes(dueDocument.bytes, [description])
                  );
                  checkNoPaymentInstructions(dueText);
                  const mark = () =>
                    act(() =>
                      actions.markAdministrationInvoicePaid({
                        invoiceId,
                        paidOn: today,
                      })
                    );
                  expect((yield* mark()).data?.changed).toBe(true);
                  expect((yield* mark()).data?.changed).toBe(false);
                }
                const issued = yield* page(detail);
                const { invoiceNumber } = issued;
                expect(issued.id).toBe(invoiceId);
                expect(issued.paymentStatus).toBe("paid");
                expect(issued.cancellation).toBeNull();
                yield* unavailable(owner, adminPdf);
                const document = yield* page(adminPdf);
                yield* Effect.promise(() =>
                  assertPdfBytes(document.bytes, [invoiceNumber, description])
                );
                yield* Effect.promise(async () => {
                  const buyerInvoice = await owner.invoicePdf(
                    locale,
                    invoiceId
                  );
                  expect(buyerInvoice.status).toBe(200);
                  expect(buyerInvoice.headers.get("cache-control")).toBe(
                    "private, no-store"
                  );
                  expect(buyerInvoice.headers.get("content-disposition")).toBe(
                    `attachment; filename="${invoiceNumber}.pdf"`
                  );
                  await assertPdfBytes(
                    new Uint8Array(await buyerInvoice.arrayBuffer()),
                    [invoiceNumber, description]
                  );
                  const exported = await exportedInvoiceRow(
                    owner,
                    locale,
                    invoiceNumber
                  );
                  expect(Number(exported?.[3])).toBe(100);
                  expect(exported?.[4]).toBe("CZK");
                  expect(exported?.[5]).toBe(
                    getCustomerInvoiceStatusLabel("paid", locale)
                  );
                  const guest = routes.web("");
                  await expectIndistinguishableNotFound([
                    await guest.invoiceExport(locale),
                    await guest.invoicePdf(locale, invoiceId),
                    await web.invoicePdf(locale, invoiceId),
                    await foreign.web(routes).invoicePdf(locale, invoiceId),
                  ]);
                });
                for (const platform of ["native", "pwa"] as const) {
                  const history = yield* customer.listInvoices(
                    platform,
                    locale
                  );
                  expect(history.invoices.map((item) => item.id)).toEqual([
                    apiInvoiceId,
                  ]);
                  const original = yield* customer.getInvoicePdf(
                    apiInvoiceId,
                    platform
                  );
                  expect(original.headers.get("cache-control")).toBe(
                    "private, no-store"
                  );
                  expect(original.headers.get("content-disposition")).toBe(
                    `attachment; filename="${invoiceNumber}.pdf"`
                  );
                  yield* Effect.promise(() =>
                    assertPdfBytes(original.bytes, [invoiceNumber, description])
                  );
                }
                if (!first) {
                  const resend = yield* act(() =>
                    actions.retryAdministrationInvoice({ invoiceId })
                  );
                  expect(resend.data?.reservationId).toBeNull();
                  // Delivery was accepted when the invoice was issued.
                  expect(resend.data?.changed).toBe(false);
                  const partial = {
                    invoiceId,
                    confirmedCustomerNotice: true,
                    amount: "20.00",
                    requestId: crypto.randomUUID(),
                  };
                  const credit = () =>
                    act(() => actions.creditAdministrationInvoice(partial));
                  const note = yield* credit();
                  expect(note.data?.outcome).toBe("credited");
                  if (!note.data) throw new Error("Missing partial credit");
                  const {
                    creditNoteId,
                    correctiveDocumentNumber: partialNumber,
                  } = note.data;
                  const again = yield* credit();
                  expect(again.data?.outcome).toBe("already_credited");
                  expect(again.data?.creditNoteId).toBe(creditNoteId);
                  const adjusted = yield* page(detail);
                  expect(adjusted.partialCredits?.length).toBe(1);
                  const creditPdf = yield* page(() =>
                    pages.loadInvoiceAdministrationPartialCreditPdf(
                      locale,
                      invoiceId,
                      creditNoteId
                    )
                  );
                  yield* Effect.promise(() =>
                    assertPdfBytes(creditPdf.bytes, [
                      invoiceNumber,
                      partialNumber,
                    ])
                  );
                }
                const cancellation = yield* act(() =>
                  actions.previewAdministrationInvoiceCancellation({
                    invoiceId,
                  })
                );
                expect(cancellation.data?.state).toBe("live");
                const cancelled = yield* act(() =>
                  actions.cancelAdministrationInvoice({
                    invoiceId,
                    confirmedCustomerNotice: true,
                  })
                );
                expect(cancelled.data?.outcome).toBe("cancelled");
                if (!cancelled.data)
                  throw new Error("Missing corrective document");
                const { correctiveDocumentNumber } = cancelled.data;
                expect(yield* cancellations(db)).toEqual([{ id: documentId }]);
                const rows = (yield* list()).items;
                expect(rows).toHaveLength(1);
                const linked = (customerId: string) =>
                  page(() =>
                    pages.loadLinkedInvoices(
                      {
                        customerId:
                          AdministrationDotyposCustomerId.make(customerId),
                      },
                      5
                    )
                  );
                expect(yield* linked(firstBookingCustomerId)).toEqual(rows);
                expect(yield* linked("other-customer")).toEqual([]);
                const [row] = rows;
                if (!row || "documentUnavailable" in row)
                  throw new Error("Expected readable invoice");
                expect(row.cancellation?.correctiveDocumentNumber).toBe(
                  correctiveDocumentNumber
                );
                const verifyNote = (bytes: Uint8Array) =>
                  Effect.promise(() =>
                    assertPdfBytes(bytes, [
                      invoiceNumber,
                      correctiveDocumentNumber,
                    ])
                  );
                yield* verifyNote((yield* page(correct)).bytes);
                const ownerNote = () =>
                  Effect.promise(() =>
                    owner.correctiveDocumentPdf(locale, invoiceId)
                  );
                const download = yield* ownerNote();
                expect(download.status).toBe(200);
                expect(download.headers.get("cache-control")).toBe(
                  "private, no-store"
                );
                yield* verifyNote(
                  new Uint8Array(
                    yield* Effect.promise(() => download.arrayBuffer())
                  )
                );
                yield* Effect.promise(async () =>
                  expectIndistinguishableNotFound([
                    await web.correctiveDocumentPdf(locale, invoiceId),
                    await foreign
                      .web(routes)
                      .correctiveDocumentPdf(locale, invoiceId),
                    await routes
                      .web("")
                      .correctiveDocumentPdf(locale, invoiceId),
                  ])
                );
                for (const platform of ["native", "pwa"] as const) {
                  const history = yield* customer.listInvoices(
                    platform,
                    locale
                  );
                  expect(history.invoices.map((item) => item.id)).toEqual([
                    apiInvoiceId,
                  ]);
                  expect(
                    history.invoices[0]?.cancellation?.correctiveDocumentNumber
                  ).toBe(correctiveDocumentNumber);
                  const note = yield* customer.getCorrectiveDocumentPdf(
                    apiInvoiceId,
                    platform
                  );
                  expect(note.headers.get("cache-control")).toBe(
                    "private, no-store"
                  );
                  yield* verifyNote(note.bytes);
                  for (const [client, refusal] of [
                    [
                      actor.app(routes.app, origin),
                      new CustomerAccountLinkRequired({
                        reason: "profile-missing",
                      }),
                    ],
                    [
                      foreign.app(routes.app, origin),
                      new CustomerSessionRequired(),
                    ],
                  ] as const) {
                    expect(
                      yield* Effect.flip(
                        client.getCorrectiveDocumentPdf(apiInvoiceId, platform)
                      )
                    ).toEqual(refusal);
                  }
                }
                const archive = yield* act(() =>
                  actions.archiveAdministrationInvoice({ invoiceId })
                );
                expect(archive.data?.changed).toBe(true);
                expect((yield* list()).total).toBe(0);
                expect(yield* linked(firstBookingCustomerId)).toEqual([]);
                for (const hidden of [detail, adminPdf, correct])
                  yield* unavailable(web, hidden);
                expect((yield* ownerNote()).status).toBe(200);
                const events = yield* audit(db);
                expect(
                  events.map(
                    (event) => [event.operation, event.outcome] as const
                  )
                ).toEqual([
                  ["administration.createInvoice", "succeeded"],
                  ["administration.createInvoice", "replayed"],
                  ...(first
                    ? []
                    : ([
                        ["administration.markInvoicePaid", "succeeded"],
                        ["administration.markInvoicePaid", "replayed"],
                        ["administration.resendInvoice", "replayed"],
                        ["administration.creditInvoice", "succeeded"],
                        ["administration.creditInvoice", "replayed"],
                      ] as const)),
                  ["administration.cancelInvoice", "succeeded"],
                  ["administration.archiveInvoice", "succeeded"],
                ]);
                for (const event of events) {
                  expect(event.actor).toBe(actor.accountId);
                  expect(event.cli).toBeNull();
                  expect(event.assistant).toBeNull();
                }
                expect(yield* records(sibling)).toEqual(before);
                expect(yield* cancellations(sibling)).toEqual(
                  priorCancellations
                );
                expect(yield* audit(sibling)).toEqual(priorActions);
                expect(
                  otherDirectory.get(firstBookingCustomerId) === other
                ).toBe(true);
              })
            );
          await visit(
            one,
            firstBystander,
            firstCustomer,
            secondCustomer,
            secondBystander
          );
          await visit(
            two,
            secondBystander,
            secondCustomer,
            firstCustomer,
            firstBystander
          );
        },
        { website: {} }
      );
    }, 120_000);
  }
);
