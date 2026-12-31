import { expect } from "bun:test";
import type { DotyposCustomerId } from "@deskohub/dotypos";
import { isConsoleEmailDeliveryId } from "@deskohub/email";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { InMemoryDotyposFixture } from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import {
  CustomerAccountLinkRequired,
  CustomerInvoiceId,
  CustomerInvoiceNotFound,
  CustomerRequestRejected,
  CustomerSessionRequired,
} from "@deskohub/workspace-customer-api";
import { accountingSnapshotKeyIdSchema } from "@deskohub/workspace-domain/features/accounting/accounting-document-snapshot";
import type { CorrectiveDocumentNumber } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import {
  type InvoiceId,
  invoiceIdSchema,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  formatMoney,
  type Money,
  moneyToDecimalString,
} from "@deskohub/workspace-domain/shared/money/money";
import {
  type PlainDate,
  plainDateSpanToInstants,
  plainDateStringSchema,
  temporalInstantToPlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { BigDecimal, Effect } from "effect";
import { createElement } from "react";
import { prerender } from "react-dom/static";
import {
  contractWithdrawals,
  correctiveDocuments,
  invoiceCancellationNoticeDeliveries,
  invoiceCancellations,
  invoiceEmailDeliveries,
  invoices,
} from "@/db/schema";
import { InvoiceHistoryPanel } from "@/features/account/components/billing/invoice-history";
import { loadCustomerInvoiceHistory } from "@/features/account/invoice-history.server";
import {
  getAccountCorrectiveDocumentPdfPath,
  getAccountInvoiceExportPath,
  getAccountInvoicePdfPath,
} from "@/features/account/routes";
import {
  getCustomerInvoiceCsvColumns,
  getCustomerInvoiceStatusLabel,
} from "@/features/accounting/customer-invoice";
import { getWorkspaceProductTierTitle } from "@/features/checkout/product-catalog.i18n";
import { parseCsv } from "@/shared/testing/csv.test-utils";
import { extractPdfText } from "@/shared/testing/pdf-text.test-utils";
import type { WorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import { loadInstalledPage } from "./preview-checkout-page.test-utils";
import type { appAccount } from "./preview-frontend-application.test-utils";
import type { PreviewRoutes } from "./preview-routes.test-utils";

export type PreviewInvoiceMode = "none" | "requested";

export const syntheticInvoiceAddress = {
  line1: "Synthetic Invoice 1",
  city: "Praha",
  postalCode: "110 00",
  country: "CZ",
} as const;

export const previewBillingSelection = (invoice: PreviewInvoiceMode) =>
  invoice === "requested"
    ? ({
        purpose: "personal",
        invoice: "requested",
        address: syntheticInvoiceAddress,
      } as const)
    : ({ purpose: "personal", invoice: "none" } as const);

export interface IssuedPreviewInvoice {
  readonly id: InvoiceId;
  readonly invoiceNumber: InvoiceNumber;
  readonly issuedAt: Temporal.Instant;
}

export interface SimulatedInvoiceEmailRecord {
  readonly audience: "customer" | "internal";
  readonly ownReservation: boolean;
  readonly foreign: boolean;
  readonly idempotencyKey: string | undefined;
  readonly pdfAttachments: readonly {
    readonly filename: string;
    readonly contentType: string | undefined;
    readonly bytes: Uint8Array;
  }[];
}

const exactDecimal = (amount: string) =>
  BigDecimal.format(BigDecimal.normalize(BigDecimal.fromStringUnsafe(amount)));

const issuedOnDate = (issuedAt: Temporal.Instant) =>
  plainDateStringSchema.make(
    temporalInstantToPlainDate({
      instant: issuedAt,
      timeZone: workspaceSiteConstants.location.timeZone,
    }).toString()
  );

const previewSnapshotKey = accountingSnapshotKeyIdSchema.make("PREVIEW_V1");

const describePrivateRefusal = async (response: Response) => ({
  status: response.status,
  cacheControl: response.headers.get("cache-control"),
  bodyLength: (await response.arrayBuffer()).byteLength,
});

export const expectIndistinguishableNotFound = async (
  responses: readonly Response[]
) => {
  const [reference, ...rest] = await Promise.all(
    responses.map(describePrivateRefusal)
  );
  if (!reference) throw new Error("Missing private response");
  expect(reference).toEqual({
    status: 404,
    cacheControl: "private, no-store",
    bodyLength: 0,
  });
  for (const actual of rest) {
    expect(actual).toEqual(reference);
  }
};

const formatPdfMoney = (money: Money, locale: SupportedLocale) =>
  formatMoney(money, locale).replaceAll(/\s+/g, " ");

export const assertPdfBytes = async (
  bytes: Uint8Array,
  expectedSnippets: readonly string[]
) => {
  expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");
  const { text } = await extractPdfText(bytes);
  // Keep extracted document text out of assertion failure output.
  for (const snippet of expectedSnippets) {
    expect(text.includes(snippet)).toBe(true);
  }
  return text;
};

export const verifyNoAccountingRows = async (
  database: WorkspacePostgresSuiteDatabase
) => {
  expect(
    await Effect.runPromise(
      database.db.select({ id: invoices.id }).from(invoices)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      database.db
        .select({ id: invoiceEmailDeliveries.id })
        .from(invoiceEmailDeliveries)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      database.db
        .select({ invoiceId: invoiceCancellations.invoiceId })
        .from(invoiceCancellations)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      database.db
        .select({ cancelledInvoiceId: correctiveDocuments.cancelledInvoiceId })
        .from(correctiveDocuments)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      database.db
        .select({ id: invoiceCancellationNoticeDeliveries.id })
        .from(invoiceCancellationNoticeDeliveries)
    )
  ).toEqual([]);
};

export const verifyIssuedInvoiceState = async (input: {
  readonly mode: PreviewInvoiceMode;
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly orderId: WorkspaceReservationId;
  readonly paidAttemptId: PaymentAttemptId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly dotypos: InMemoryDotyposFixture;
  readonly buyerName: string;
}): Promise<IssuedPreviewInvoice | undefined> => {
  const customer = input.dotypos.customers.get(input.dotyposCustomerId);
  if (!customer) throw new Error("Expected synthetic Dotypos customer.");
  if (input.mode === "none") {
    await verifyNoAccountingRows(input.database);
    expect(customer.addressLine1).toBeUndefined();
    expect(customer.city).toBeUndefined();
    expect(customer.zip).toBeUndefined();
    expect(customer.country).toBeUndefined();
    return undefined;
  }

  expect({
    addressLine1: customer.addressLine1 ?? "",
    addressLine2: customer.addressLine2 ?? "",
    city: customer.city ?? "",
    zip: customer.zip ?? "",
    country: customer.country ?? "",
    companyName: customer.companyName ?? "",
    companyId: customer.companyId ?? "",
    vatId: customer.vatId ?? "",
  }).toEqual({
    addressLine1: syntheticInvoiceAddress.line1,
    addressLine2: "",
    city: syntheticInvoiceAddress.city,
    zip: syntheticInvoiceAddress.postalCode,
    country: syntheticInvoiceAddress.country,
    companyName: "",
    companyId: "",
    vatId: "",
  });

  const invoiceRows = await Effect.runPromise(
    input.database.db
      .select({
        id: invoices.id,
        workspaceReservationId: invoices.workspaceReservationId,
        paymentAttemptId: invoices.paymentAttemptId,
        dotyposCustomerId: invoices.dotyposCustomerId,
        invoiceNumber: invoices.invoiceNumber,
        numberingSequence: invoices.numberingSequence,
        keyId: invoices.keyId,
        issuedAt: invoices.issuedAt,
        replacesInvoiceId: invoices.replacesInvoiceId,
      })
      .from(invoices)
  );
  expect(invoiceRows).toHaveLength(1);
  const [issued] = invoiceRows;
  if (!issued) throw new Error("Expected one issued invoice row.");
  expect(issued.workspaceReservationId).toBe(input.orderId);
  expect(issued.paymentAttemptId).toBe(input.paidAttemptId);
  expect(issued.dotyposCustomerId).toBe(input.dotyposCustomerId);
  expect(issued.invoiceNumber).toMatch(/^WS-FV-\d{4}-000001$/);
  expect(issued.numberingSequence).toBe(1);
  expect(issued.keyId).toBe(previewSnapshotKey);
  expect(issued.replacesInvoiceId).toBeNull();

  const deliveries = await Effect.runPromise(
    input.database.db
      .select({
        invoiceId: invoiceEmailDeliveries.invoiceId,
        audience: invoiceEmailDeliveries.audience,
        state: invoiceEmailDeliveries.state,
        attemptCount: invoiceEmailDeliveries.attemptCount,
        acceptedAt: invoiceEmailDeliveries.acceptedAt,
        providerDeliveryId: invoiceEmailDeliveries.providerDeliveryId,
        failureCode: invoiceEmailDeliveries.failureCode,
      })
      .from(invoiceEmailDeliveries)
  );
  expect(deliveries).toHaveLength(2);
  for (const audience of ["customer", "internal"] as const) {
    const row = deliveries.find((item) => item.audience === audience);
    expect(row).toMatchObject({
      invoiceId: issued.id,
      audience,
      state: "accepted",
      attemptCount: 1,
      failureCode: null,
    });
    expect(row?.acceptedAt).not.toBeNull();
    expect(row?.providerDeliveryId).not.toBeNull();
    if (row?.providerDeliveryId) {
      expect(isConsoleEmailDeliveryId(row.providerDeliveryId)).toBe(true);
    }
  }

  expect(
    await Effect.runPromise(
      input.database.db
        .select({ invoiceId: invoiceCancellations.invoiceId })
        .from(invoiceCancellations)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      input.database.db
        .select({ cancelledInvoiceId: correctiveDocuments.cancelledInvoiceId })
        .from(correctiveDocuments)
    )
  ).toEqual([]);
  expect(
    await Effect.runPromise(
      input.database.db
        .select({ id: invoiceCancellationNoticeDeliveries.id })
        .from(invoiceCancellationNoticeDeliveries)
    )
  ).toEqual([]);

  return {
    id: invoiceIdSchema.make(issued.id),
    invoiceNumber: issued.invoiceNumber,
    issuedAt: issued.issuedAt,
  };
};

export const verifySimulatedInvoiceEmails = async (input: {
  readonly mode: PreviewInvoiceMode;
  readonly locale: SupportedLocale;
  readonly invoice: IssuedPreviewInvoice | undefined;
  readonly invoiceEmails: readonly SimulatedInvoiceEmailRecord[];
  readonly expectedPrice: Money;
  readonly buyerName: string;
}) => {
  if (input.mode === "none" || !input.invoice) {
    expect(input.invoiceEmails).toEqual([]);
    return;
  }
  expect(input.invoiceEmails).toHaveLength(2);
  const expectedFileName = `${input.invoice.invoiceNumber}.pdf`;
  const expectedTotal = formatPdfMoney(input.expectedPrice, input.locale);
  for (const audience of ["customer", "internal"] as const) {
    const sent = input.invoiceEmails.find((item) => item.audience === audience);
    if (!sent) {
      throw new Error(`Missing simulated ${audience} invoice email.`);
    }
    expect(sent.ownReservation).toBe(false);
    expect(sent.foreign).toBe(false);
    expect(sent.idempotencyKey).toBe(
      `workspace-invoice-${audience}-${input.invoice.id}`
    );
    expect(sent.pdfAttachments).toHaveLength(1);
    const [attachment] = sent.pdfAttachments;
    if (!attachment) throw new Error("Missing simulated invoice PDF.");
    expect(attachment.filename).toBe(expectedFileName);
    expect(attachment.contentType).toBe("application/pdf");
    await assertPdfBytes(attachment.bytes, [
      input.invoice.invoiceNumber,
      expectedTotal,
      input.buyerName,
      syntheticInvoiceAddress.line1,
      syntheticInvoiceAddress.city,
    ]);
  }
};

export const verifyCancelledInvoiceState = async (input: {
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly invoice: IssuedPreviewInvoice;
}): Promise<{
  readonly correctiveDocumentNumber: CorrectiveDocumentNumber;
}> => {
  const invoiceRows = await Effect.runPromise(
    input.database.db
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        issuedAt: invoices.issuedAt,
      })
      .from(invoices)
  );
  expect(invoiceRows).toEqual([
    {
      id: input.invoice.id,
      invoiceNumber: input.invoice.invoiceNumber,
      issuedAt: input.invoice.issuedAt,
    },
  ]);

  const [withdrawal] = await Effect.runPromise(
    input.database.db
      .select({ id: contractWithdrawals.id })
      .from(contractWithdrawals)
  );
  if (!withdrawal) throw new Error("Expected recorded contract withdrawal.");

  const cancellations = await Effect.runPromise(
    input.database.db
      .select({
        invoiceId: invoiceCancellations.invoiceId,
        cause: invoiceCancellations.cause,
        actorAccountId: invoiceCancellations.actorAccountId,
        actorAccountEmail: invoiceCancellations.actorAccountEmail,
        withdrawalId: invoiceCancellations.withdrawalId,
      })
      .from(invoiceCancellations)
  );
  expect(cancellations).toEqual([
    {
      invoiceId: input.invoice.id,
      cause: "invoice_cancellation",
      actorAccountId: null,
      actorAccountEmail: "customer-withdrawal",
      withdrawalId: withdrawal.id,
    },
  ]);

  const docs = await Effect.runPromise(
    input.database.db
      .select({
        cancelledInvoiceId: correctiveDocuments.cancelledInvoiceId,
        documentNumber: correctiveDocuments.documentNumber,
        numberingSequence: correctiveDocuments.numberingSequence,
        keyId: correctiveDocuments.keyId,
        eventAt: correctiveDocuments.eventAt,
      })
      .from(correctiveDocuments)
  );
  expect(docs).toHaveLength(1);
  const [doc] = docs;
  if (!doc) throw new Error("Expected one corrective document row.");
  expect(doc.cancelledInvoiceId).toBe(input.invoice.id);
  expect(doc.documentNumber).toMatch(/^WS-OD-\d{4}-000001$/);
  expect(doc.numberingSequence).toBe(1);
  expect(doc.keyId).toBe(previewSnapshotKey);
  expect(doc.eventAt).not.toBeNull();

  const notices = await Effect.runPromise(
    input.database.db
      .select({
        invoiceId: invoiceCancellationNoticeDeliveries.invoiceId,
        audience: invoiceCancellationNoticeDeliveries.audience,
        state: invoiceCancellationNoticeDeliveries.state,
        attemptCount: invoiceCancellationNoticeDeliveries.attemptCount,
        acceptedAt: invoiceCancellationNoticeDeliveries.acceptedAt,
        providerDeliveryId:
          invoiceCancellationNoticeDeliveries.providerDeliveryId,
        failureCode: invoiceCancellationNoticeDeliveries.failureCode,
      })
      .from(invoiceCancellationNoticeDeliveries)
  );
  expect(notices).toHaveLength(2);
  for (const audience of ["customer", "internal"] as const) {
    const row = notices.find((item) => item.audience === audience);
    expect(row).toMatchObject({
      invoiceId: input.invoice.id,
      audience,
      state: "accepted",
      attemptCount: 1,
      failureCode: null,
    });
    expect(row?.acceptedAt).not.toBeNull();
    expect(row?.providerDeliveryId).not.toBeNull();
    if (row?.providerDeliveryId) {
      expect(isConsoleEmailDeliveryId(row.providerDeliveryId)).toBe(true);
    }
  }

  return { correctiveDocumentNumber: doc.documentNumber };
};

type Website = ReturnType<PreviewRoutes["web"]>;
type AppClient = ReturnType<typeof appAccount>;

const renderInvoiceHistoryMarkup = async (
  history: Awaited<ReturnType<typeof loadCustomerInvoiceHistory>>,
  locale: SupportedLocale
) => {
  const { prelude } = await prerender(
    createElement(InvoiceHistoryPanel, {
      history: Promise.resolve(history),
      locale,
    })
  );
  return new Response(prelude).text();
};

export const checkEmptyInstalledInvoices = (input: {
  readonly locale: SupportedLocale;
  readonly web: Website;
  readonly ownApp: AppClient;
  readonly foreignInvoiceId?: InvoiceId;
}) =>
  Effect.gen(function* () {
    const history = yield* loadInstalledPage(input.web, input.locale, () =>
      loadCustomerInvoiceHistory(input.locale)
    );
    expect(history).toEqual({ kind: "empty" });
    for (const platform of ["native", "pwa"] as const) {
      expect(yield* input.ownApp.listInvoices(platform, input.locale)).toEqual({
        invoices: [],
      });
    }
    const { foreignInvoiceId } = input;
    if (!foreignInvoiceId) return;
    const foreignId = CustomerInvoiceId.make(foreignInvoiceId);
    yield* Effect.promise(async () => {
      await expectIndistinguishableNotFound([
        await input.web.invoicePdf(input.locale, foreignInvoiceId),
        await input.web.correctiveDocumentPdf(input.locale, foreignInvoiceId),
      ]);
    });
    for (const platform of ["native", "pwa"] as const) {
      expect(
        yield* input.ownApp.getInvoicePdf(foreignId, platform).pipe(Effect.flip)
      ).toEqual(new CustomerInvoiceNotFound());
      expect(
        yield* input.ownApp
          .getCorrectiveDocumentPdf(foreignId, platform)
          .pipe(Effect.flip)
      ).toEqual(new CustomerInvoiceNotFound());
    }
  });

type InvoicePhase =
  | { readonly phase: "issued" }
  | {
      readonly phase: "cancelled";
      readonly correctiveDocumentNumber: CorrectiveDocumentNumber;
      readonly priorInvoicePdfText: string;
    };

type Reader = { readonly web: Website; readonly app: AppClient };
export const exportedInvoiceRow = async (
  web: Website,
  locale: SupportedLocale,
  invoiceNumber: string
) => {
  const exportResponse = await web.invoiceExport(locale);
  expect(exportResponse.status).toBe(200);
  expect(exportResponse.headers.get("content-type")).toBe(
    "text/csv; charset=utf-8"
  );
  expect(exportResponse.headers.get("cache-control")).toBe("private, no-store");
  const [header, ...rows] = parseCsv(await exportResponse.text());
  expect(header).toEqual(
    getCustomerInvoiceCsvColumns(locale).map((column) => column.header)
  );
  expect(rows).toHaveLength(1);
  const [row] = rows;
  expect(row?.[0]).toBe(invoiceNumber);

  return row;
};

export const checkInstalledInvoiceAccess = (
  input: InvoicePhase & {
    readonly locale: SupportedLocale;
    readonly ownOrigin: string;
    readonly siblingOrigin: string;
    readonly date: PlainDate;
    readonly orderId: WorkspaceReservationId;
    readonly expectedPrice: Money;
    readonly buyerName: string;
    readonly invoice: IssuedPreviewInvoice;
    readonly owner: Reader;
    readonly crossBuyer: Reader;
    readonly bystander: Reader;
    readonly siblingCustomer: Reader;
    readonly guest: Reader;
  }
) =>
  Effect.gen(function* () {
    const { invoice, locale } = input;
    const apiInvoiceId = CustomerInvoiceId.make(invoice.id);
    const expectedAmount = moneyToDecimalString(input.expectedPrice);
    const formattedRefundAmount = `${expectedAmount} ${input.expectedPrice.currency}`;
    const formattedCorrectiveTotal = `−${formattedRefundAmount}`;
    const expectedDaySpan = plainDateSpanToInstants({
      startsOn: Temporal.PlainDate.from(input.date),
      endsOn: Temporal.PlainDate.from(input.date),
      timeZone: workspaceSiteConstants.location.timeZone,
    });
    const expectedProductName = getWorkspaceProductTierTitle(
      "open-space",
      locale
    );
    const expectedIssuedOn = issuedOnDate(invoice.issuedAt);

    // 1. Website invoice history list + rendered component markup
    const ownerHistory = yield* loadInstalledPage(input.owner.web, locale, () =>
      loadCustomerInvoiceHistory(locale)
    );
    expect(ownerHistory.kind).toBe("populated");
    if (ownerHistory.kind !== "populated") {
      return yield* Effect.die("Expected populated website invoice history.");
    }
    expect(ownerHistory.exportPath).toBe(getAccountInvoiceExportPath(locale));
    expect(ownerHistory.invoices).toHaveLength(1);
    const [listed] = ownerHistory.invoices;
    if (!listed) return yield* Effect.die("Expected one invoice history row.");
    expect(listed.invoice.id).toBe(invoice.id);
    expect(listed.invoice.invoiceNumber).toBe(invoice.invoiceNumber);
    expect(listed.invoice.workspaceReservationId).toBe(input.orderId);
    expect(listed.invoice.issuedOn).toBe(expectedIssuedOn);
    expect(listed.invoice.total).toEqual({
      amount: expectedAmount,
      currency: input.expectedPrice.currency,
    });
    expect(listed.invoice.paymentStatus).toBe("paid");
    expect(listed.pdfPath).toBe(getAccountInvoicePdfPath(locale, invoice.id));
    if (input.phase === "issued") {
      expect(listed.invoice.cancellation).toBeNull();
      expect(listed.correctiveDocument).toBeNull();
    } else {
      expect(listed.invoice.cancellation).toEqual({
        correctiveDocumentNumber: input.correctiveDocumentNumber,
      });
      expect(listed.correctiveDocument).toEqual({
        documentNumber: input.correctiveDocumentNumber,
        pdfPath: getAccountCorrectiveDocumentPdfPath(locale, invoice.id),
      });
    }

    const panelHtml = yield* Effect.promise(() =>
      renderInvoiceHistoryMarkup(ownerHistory, locale)
    );
    // Keep rendered customer markup out of assertion failure output.
    expect(panelHtml.includes('data-slot="invoice-row"')).toBe(true);
    expect(panelHtml.includes(invoice.invoiceNumber)).toBe(true);
    expect(panelHtml.includes(`href="${listed.pdfPath}"`)).toBe(true);
    expect(panelHtml.includes(`href="${ownerHistory.exportPath}"`)).toBe(true);
    if (input.phase === "issued") {
      expect(
        panelHtml.includes('data-slot="invoice-corrective-document"')
      ).toBe(false);
    } else {
      expect(
        panelHtml.includes('data-slot="invoice-corrective-document"')
      ).toBe(true);
      expect(panelHtml.includes(input.correctiveDocumentNumber)).toBe(true);
      expect(
        panelHtml.includes(
          `href="${getAccountCorrectiveDocumentPdfPath(locale, invoice.id)}"`
        )
      ).toBe(true);
    }

    // Website non-owners see no invoice in history list.
    expect(
      yield* loadInstalledPage(input.crossBuyer.web, locale, () =>
        loadCustomerInvoiceHistory(locale)
      )
    ).toEqual({ kind: "empty" });
    for (const unavailableWeb of [
      input.bystander.web,
      input.siblingCustomer.web,
      input.guest.web,
    ]) {
      expect(
        yield* loadInstalledPage(unavailableWeb, locale, () =>
          loadCustomerInvoiceHistory(locale)
        )
      ).toEqual({ kind: "unavailable" });
    }

    // 2. Website PDF, corrective PDF, and CSV export routes
    const ownerInvoicePdfText = yield* Effect.promise(async () => {
      const response = await input.owner.web.invoicePdf(locale, invoice.id);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      expect(response.headers.get("content-disposition")).toBe(
        `attachment; filename="${invoice.invoiceNumber}.pdf"`
      );
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const bytes = new Uint8Array(await response.arrayBuffer());
      const formattedPdfTotal = formatPdfMoney(input.expectedPrice, locale);
      const text = await assertPdfBytes(bytes, [
        invoice.invoiceNumber,
        formattedPdfTotal,
        input.buyerName,
        syntheticInvoiceAddress.line1,
        syntheticInvoiceAddress.city,
      ]);
      if (input.phase === "cancelled") {
        expect(text === input.priorInvoicePdfText).toBe(true);
      }
      return text;
    });

    if (input.phase === "issued") {
      yield* Effect.promise(async () => {
        await expectIndistinguishableNotFound([
          await input.owner.web.correctiveDocumentPdf(locale, invoice.id),
          await input.owner.web.invoicePdf(locale, crypto.randomUUID()),
          await input.owner.web.invoicePdf(locale, invoice.invoiceNumber),
          await input.crossBuyer.web.invoicePdf(locale, invoice.id),
          await input.crossBuyer.web.correctiveDocumentPdf(locale, invoice.id),
          await input.bystander.web.invoicePdf(locale, invoice.id),
          await input.siblingCustomer.web.invoicePdf(locale, invoice.id),
          await input.guest.web.invoicePdf(locale, invoice.id),
          await input.guest.web.correctiveDocumentPdf(locale, invoice.id),
        ]);
      });
    } else {
      const correctiveNumber = input.correctiveDocumentNumber;
      yield* Effect.promise(async () => {
        const response = await input.owner.web.correctiveDocumentPdf(
          locale,
          invoice.id
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("application/pdf");
        expect(response.headers.get("content-disposition")).toBe(
          `attachment; filename="${correctiveNumber}.pdf"`
        );
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        const bytes = new Uint8Array(await response.arrayBuffer());
        await assertPdfBytes(bytes, [
          correctiveNumber,
          invoice.invoiceNumber,
          formattedCorrectiveTotal,
          formattedRefundAmount,
          input.buyerName,
          syntheticInvoiceAddress.line1,
        ]);

        await expectIndistinguishableNotFound([
          await input.owner.web.correctiveDocumentPdf(
            locale,
            crypto.randomUUID()
          ),
          await input.owner.web.correctiveDocumentPdf(
            locale,
            invoice.invoiceNumber
          ),
          await input.crossBuyer.web.invoicePdf(locale, invoice.id),
          await input.crossBuyer.web.correctiveDocumentPdf(locale, invoice.id),
          await input.bystander.web.correctiveDocumentPdf(locale, invoice.id),
          await input.siblingCustomer.web.correctiveDocumentPdf(
            locale,
            invoice.id
          ),
          await input.guest.web.correctiveDocumentPdf(locale, invoice.id),
        ]);
      });
    }

    yield* Effect.promise(async () => {
      const row = await exportedInvoiceRow(
        input.owner.web,
        locale,
        invoice.invoiceNumber
      );
      expect(row?.[1]).toBe(expectedIssuedOn);
      expect(exactDecimal(row?.[3] ?? "")).toBe(exactDecimal(expectedAmount));
      expect(row?.[4]).toBe(input.expectedPrice.currency);
      if (input.phase === "issued") {
        expect(row?.[5]).toBe(getCustomerInvoiceStatusLabel("paid", locale));
        expect(row?.[6]).toBe("");
      } else {
        expect(row?.[5]).toBe(
          getCustomerInvoiceStatusLabel("cancelled", locale)
        );
        expect(row?.[6]).toBe(input.correctiveDocumentNumber);
        expect(row?.[8]).toBe("0.00");
      }

      const crossExport = await input.crossBuyer.web.invoiceExport(locale);
      expect(crossExport.status).toBe(200);
      expect(parseCsv(await crossExport.text())).toHaveLength(1);

      await expectIndistinguishableNotFound([
        await input.bystander.web.invoiceExport(locale),
        await input.siblingCustomer.web.invoiceExport(locale),
        await input.guest.web.invoiceExport(locale),
      ]);
    });

    // 3. Native and PWA Customer API list + PDF + corrective PDF + access control
    for (const platform of ["native", "pwa"] as const) {
      const list = yield* input.owner.app.listInvoices(platform, locale);
      expect(list.invoices).toHaveLength(1);
      expect(list.invoices[0]).toEqual({
        id: apiInvoiceId,
        invoiceNumber: invoice.invoiceNumber,
        issuedOn: expectedIssuedOn,
        total: {
          amount: expectedAmount,
          currency: input.expectedPrice.currency,
        },
        paymentStatus: "paid",
        orderId: input.orderId,
        ...(input.phase === "cancelled" && {
          cancellation: {
            correctiveDocumentNumber: input.correctiveDocumentNumber,
            correctiveDocumentDownloadable: true,
          },
        }),
        reservation: {
          productName: expectedProductName,
          startsAt: expectedDaySpan.startsAt.toString(),
          endsAt: expectedDaySpan.endsAt.toString(),
        },
      });

      const appPdf = yield* input.owner.app.getInvoicePdf(
        apiInvoiceId,
        platform
      );
      expect(appPdf.headers.get("content-type")).toBe("application/pdf");
      expect(appPdf.headers.get("content-disposition")).toBe(
        `attachment; filename="${invoice.invoiceNumber}.pdf"`
      );
      expect(appPdf.headers.get("cache-control")).toBe("private, no-store");
      const formattedPdfTotal = formatPdfMoney(input.expectedPrice, locale);
      const appInvoiceText = yield* Effect.promise(() =>
        assertPdfBytes(appPdf.bytes, [
          invoice.invoiceNumber,
          formattedPdfTotal,
          input.buyerName,
        ])
      );
      expect(appInvoiceText === ownerInvoicePdfText).toBe(true);

      if (input.phase === "issued") {
        expect(
          yield* input.owner.app
            .getCorrectiveDocumentPdf(apiInvoiceId, platform)
            .pipe(Effect.flip)
        ).toEqual(new CustomerInvoiceNotFound());
      } else {
        const correctiveNumber = input.correctiveDocumentNumber;
        const appCorrective = yield* input.owner.app.getCorrectiveDocumentPdf(
          apiInvoiceId,
          platform
        );
        expect(appCorrective.headers.get("content-type")).toBe(
          "application/pdf"
        );
        expect(appCorrective.headers.get("content-disposition")).toBe(
          `attachment; filename="${correctiveNumber}.pdf"`
        );
        expect(appCorrective.headers.get("cache-control")).toBe(
          "private, no-store"
        );
        yield* Effect.promise(() =>
          assertPdfBytes(appCorrective.bytes, [
            correctiveNumber,
            invoice.invoiceNumber,
            formattedCorrectiveTotal,
            input.buyerName,
          ])
        );
      }

      // Cross-buyer (linked, same preview): empty list, not found for both PDFs.
      expect(
        yield* input.crossBuyer.app.listInvoices(platform, locale)
      ).toEqual({ invoices: [] });
      expect(
        yield* input.crossBuyer.app
          .getInvoicePdf(apiInvoiceId, platform)
          .pipe(Effect.flip)
      ).toEqual(new CustomerInvoiceNotFound());
      expect(
        yield* input.crossBuyer.app
          .getCorrectiveDocumentPdf(apiInvoiceId, platform)
          .pipe(Effect.flip)
      ).toEqual(new CustomerInvoiceNotFound());

      for (const [client, refusal] of [
        [
          input.bystander.app,
          new CustomerAccountLinkRequired({ reason: "profile-missing" }),
        ],
        [input.siblingCustomer.app, new CustomerSessionRequired()],
        [input.guest.app, new CustomerSessionRequired()],
      ] as const) {
        expect(
          yield* Effect.flip(client.listInvoices(platform, locale))
        ).toEqual(refusal);
        expect(
          yield* Effect.flip(client.getInvoicePdf(apiInvoiceId, platform))
        ).toEqual(refusal);
        expect(
          yield* Effect.flip(
            client.getCorrectiveDocumentPdf(apiInvoiceId, platform)
          )
        ).toEqual(refusal);
      }
    }

    // Request guard checks on Customer API invoices endpoint.
    for (const guardOptions of [
      { platform: "native" as const, clientHeader: false as const },
      {
        platform: "pwa" as const,
        origin: input.ownOrigin,
        clientHeader: false as const,
      },
      {
        platform: "pwa" as const,
        origin: input.ownOrigin,
        secFetchSite: "cross-site" as const,
      },
      { platform: "pwa" as const, origin: input.siblingOrigin },
    ]) {
      expect(
        yield* input.owner.app
          .listInvoices(guardOptions.platform, locale, guardOptions)
          .pipe(Effect.flip)
      ).toEqual(new CustomerRequestRejected());
    }

    return ownerInvoicePdfText;
  });
