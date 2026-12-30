import "@/shared/testing/workspace-test-env";

import { describe, expect, mock, test } from "bun:test";
import { correctiveDocumentIdSchema } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { Effect, Layer } from "effect";
import { correctiveDocumentNumberSchema } from "@/features/accounting/corrective-document";
import {
  type CustomerInvoiceSummary,
  getCustomerInvoicePartiallyCreditedLabel,
  getCustomerInvoiceStatusLabel,
} from "@/features/accounting/customer-invoice";
import { invoiceNumberSchema } from "@/features/accounting/invoice";
import { formatInvoiceTotal } from "@/features/accounting/invoice-settlement";
import { invoiceIdSchema } from "@/features/accounting/manual-invoice";
import { formatPlainDate } from "@/shared/utils/date-time-format";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import {
  CustomerInvoiceService,
  CustomerInvoicesLoadError,
  CustomerInvoicesUnavailableError,
} from "./backend/customer-invoice.service";
import { CustomerAccountAccessError } from "./customer-account";
import {
  loadCustomerInvoiceHistory,
  loadInvoiceHistory,
} from "./invoice-history.server";
import {
  getAccountCorrectiveDocumentPdfPath,
  getAccountInvoiceExportPath,
  getAccountInvoicePdfPath,
} from "./routes";

const dueInvoice: CustomerInvoiceSummary = {
  id: invoiceIdSchema.make("018f47d2-8f7c-7c5e-9f9a-6ef21f90cb23"),
  invoiceNumber: invoiceNumberSchema.make("WS-FV-2026-000042"),
  workspaceReservationId: null,
  issuedOn: plainDateStringSchema.make("2026-08-20"),
  total: { amount: "450.50", currency: "CZK" },
  paymentStatus: "due",
  dueDate: plainDateStringSchema.make("2026-09-01"),
  cancellation: null,
  reservation: null,
};
const paidInvoice: CustomerInvoiceSummary = {
  id: invoiceIdSchema.make("018f47d2-8f7c-7c5e-9f9a-6ef21f90cb24"),
  invoiceNumber: invoiceNumberSchema.make("WS-FV-2026-000041"),
  workspaceReservationId: null,
  issuedOn: plainDateStringSchema.make("2026-08-10"),
  total: { amount: "1200", currency: "CZK" },
  paymentStatus: "paid",
  dueDate: null,
  cancellation: null,
  reservation: null,
};
const correctiveDocumentNumber =
  correctiveDocumentNumberSchema.make("WS-OD-2026-000005");
/** A cancelled invoice, which requests no payment any more. */
const cancelledInvoice: CustomerInvoiceSummary = {
  ...dueInvoice,
  dueDate: null,
  id: invoiceIdSchema.make("018f47d2-8f7c-7c5e-9f9a-6ef21f90cb25"),
  invoiceNumber: invoiceNumberSchema.make("WS-FV-2026-000043"),
  cancellation: { correctiveDocumentNumber },
};

const loadWith = (
  list: ReturnType<CustomerInvoiceService["Service"]["list"]>,
  locale: "cs-CZ" | "en-US" = "cs-CZ"
) =>
  Effect.runPromise(
    loadInvoiceHistory(locale).pipe(
      Effect.provide(Layer.mock(CustomerInvoiceService, { list: () => list }))
    )
  );

describe("loadInvoiceHistory", () => {
  test("lists the account's invoices formatted in the locale", async () => {
    const history = await loadWith(Effect.succeed([dueInvoice, paidInvoice]));

    const date = (value: string) =>
      formatPlainDate({
        date: Temporal.PlainDate.from(value),
        locale: "cs-CZ",
      });
    expect(history).toEqual({
      kind: "populated",
      invoices: [
        {
          invoice: dueInvoice,
          display: {
            issuedOn: date("2026-08-20"),
            total: formatInvoiceTotal(dueInvoice.total, "cs-CZ"),
            status: getCustomerInvoiceStatusLabel("due", "cs-CZ"),
            dueDate: date("2026-09-01"),
          },
          pdfPath: getAccountInvoicePdfPath("cs-CZ", dueInvoice.id),
          correctiveDocument: null,
        },
        {
          invoice: paidInvoice,
          display: {
            issuedOn: date("2026-08-10"),
            total: formatInvoiceTotal(paidInvoice.total, "cs-CZ"),
            status: getCustomerInvoiceStatusLabel("paid", "cs-CZ"),
            dueDate: null,
          },
          pdfPath: getAccountInvoicePdfPath("cs-CZ", paidInvoice.id),
          correctiveDocument: null,
        },
      ],
      exportPath: getAccountInvoiceExportPath("cs-CZ"),
    });
  });

  test("marks a cancelled invoice cancelled, keeps its PDF and links its corrective document", async () => {
    const history = await loadWith(Effect.succeed([cancelledInvoice]));

    expect(history.kind === "populated" && history.invoices[0]).toEqual({
      invoice: cancelledInvoice,
      display: {
        issuedOn: formatPlainDate({
          date: Temporal.PlainDate.from("2026-08-20"),
          locale: "cs-CZ",
        }),
        total: formatInvoiceTotal(cancelledInvoice.total, "cs-CZ"),
        status: getCustomerInvoiceStatusLabel("cancelled", "cs-CZ"),
        dueDate: null,
      },
      pdfPath: getAccountInvoicePdfPath("cs-CZ", cancelledInvoice.id),
      correctiveDocument: {
        documentNumber: correctiveDocumentNumber,
        pdfPath: getAccountCorrectiveDocumentPdfPath(
          "cs-CZ",
          cancelledInvoice.id
        ),
      },
    });
  });

  test("keeps payment status separate from partially credited label and shows credited and remaining amounts", async () => {
    const partialCreditId = correctiveDocumentIdSchema.make(
      "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb88"
    );
    const partialNumber =
      correctiveDocumentNumberSchema.make("WS-OD-2026-000018");
    const partiallyCreditedOverdue: CustomerInvoiceSummary = {
      ...dueInvoice,
      paymentStatus: "overdue",
      partialCredits: [
        {
          id: partialCreditId,
          documentNumber: partialNumber,
          issuedOn: plainDateStringSchema.make("2026-08-24"),
          creditedAmount: { amount: "150.50", currency: "CZK" },
        },
      ],
      creditedTotal: { amount: "150.50", currency: "CZK" },
      remainingTotal: { amount: "300.00", currency: "CZK" },
    };
    const partiallyCreditedPaid: CustomerInvoiceSummary = {
      ...partiallyCreditedOverdue,
      paymentStatus: "paid",
      dueDate: null,
    };

    const history = await loadWith(
      Effect.succeed([partiallyCreditedOverdue, partiallyCreditedPaid])
    );

    expect(history.kind).toBe("populated");
    if (history.kind !== "populated") return;
    expect(history.invoices[0]?.display).toMatchObject({
      status: getCustomerInvoiceStatusLabel("overdue", "cs-CZ"),
      partiallyCredited: getCustomerInvoicePartiallyCreditedLabel("cs-CZ"),
      creditedTotal: formatInvoiceTotal(
        { amount: "150.50", currency: "CZK" },
        "cs-CZ"
      ),
      remainingTotal: formatInvoiceTotal(
        { amount: "300.00", currency: "CZK" },
        "cs-CZ"
      ),
    });
    expect(history.invoices[0]?.display.dueDate).not.toBeNull();
    expect(history.invoices[1]?.display).toMatchObject({
      status: getCustomerInvoiceStatusLabel("paid", "cs-CZ"),
      partiallyCredited: getCustomerInvoicePartiallyCreditedLabel("cs-CZ"),
      dueDate: null,
    });
  });

  test("links the downloads under the page's locale", async () => {
    const history = await loadWith(Effect.succeed([dueInvoice]), "en-US");

    expect(history.kind === "populated" && history.exportPath).toBe(
      "/en-US/account/invoices/export"
    );
    expect(history.kind === "populated" && history.invoices[0]?.pdfPath).toBe(
      `/en-US/account/invoices/${dueInvoice.id}/pdf`
    );
    const cancelled = await loadWith(
      Effect.succeed([cancelledInvoice]),
      "en-US"
    );
    expect(
      cancelled.kind === "populated" &&
        cancelled.invoices[0]?.correctiveDocument?.pdfPath
    ).toBe(
      `/en-US/account/invoices/${cancelledInvoice.id}/corrective-document`
    );
  });

  test("is empty when the account has no invoices", async () => {
    expect(await loadWith(Effect.succeed([]))).toEqual({ kind: "empty" });
  });

  test("is unavailable when the session may see no invoices", async () => {
    expect(
      await loadWith(
        Effect.fail(
          new CustomerInvoicesUnavailableError({
            account: new CustomerAccountAccessError({
              reason: "unauthenticated",
            }),
          })
        )
      )
    ).toEqual({ kind: "unavailable" });
  });

  test("fails when the invoices can't be read", async () => {
    expect(
      await loadWith(
        Effect.fail(new CustomerInvoicesLoadError({ code: "invoice.read" }))
      )
    ).toEqual({ kind: "failed" });
  });

  test("fails on a defect instead of failing the page", async () => {
    expect(await loadWith(Effect.die(new Error("synthetic defect")))).toEqual({
      kind: "failed",
    });
  });
});

describe("loadCustomerInvoiceHistory", () => {
  test("loads the history through the page runner", async () => {
    expect(
      await loadCustomerInvoiceHistory(
        "en-US",
        Layer.mock(CustomerInvoiceService, { list: () => Effect.succeed([]) })
      )
    ).toEqual({ kind: "empty" });
  });

  test("fails when the service can't be built", async () => {
    expect(
      await loadCustomerInvoiceHistory(
        "en-US",
        Layer.effect(
          CustomerInvoiceService,
          Effect.fail(new Error("synthetic configuration failure"))
        )
      )
    ).toEqual({ kind: "failed" });
  });

  test("defaults to the account transport's invoice service", async () => {
    mock.module("./backend/customer-invoice-transport.server", () => ({
      CustomerInvoiceServiceWithTransport: Layer.mock(CustomerInvoiceService, {
        list: () => Effect.succeed([]),
      }),
    }));
    expect(await loadCustomerInvoiceHistory("cs-CZ")).toEqual({
      kind: "empty",
    });
  });
});
