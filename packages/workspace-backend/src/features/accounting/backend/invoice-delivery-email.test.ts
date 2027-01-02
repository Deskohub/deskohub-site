import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  correctiveDocumentIdSchema,
  formatCorrectiveDocumentNumber,
} from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { formatInvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import { formatPlainDate } from "@deskohub/workspace-domain/shared/utils/date-time-format";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { ConfigProvider, Effect, Schema } from "effect";
import type { Invoice } from "../invoice.repository";
import { makeManualInvoiceDocument } from "../invoice-document";
import { formatInvoiceTotal } from "../invoice-settlement";
import {
  manualInvoiceInputSchema,
  normalizeManualInvoiceInput,
} from "../manual-invoice";
import { renderInvoiceDeliveryEmail } from "./invoice-delivery-email";

const makeManualInvoice = (options: {
  readonly locale: "en-US" | "cs-CZ";
  readonly paid: boolean;
  readonly dueDate?: string;
  readonly partialCreditAmount?: string;
}): Invoice => {
  const issuedAt = Temporal.Instant.from("2027-01-10T10:00:00Z");
  const dueDate = options.dueDate ?? "2027-01-28";
  const input = Schema.decodeUnknownSync(manualInvoiceInputSchema)({
    invoiceId: "01980000-0000-7000-8000-000000000014",
    dotyposCustomerId: "dotypos-customer-manual",
    buyer: {
      kind: "person",
      legalName: "Ada Lovelace",
      address: {
        line1: "Hlavní 1",
        city: "Praha",
        postalCode: "110 00",
        country: "CZ",
      },
    },
    deliveryEmail: testEmailAddress("invoice-customer"),
    locale: options.locale,
    serviceDate: "2027-01-10",
    payment: options.paid
      ? { status: "paid", date: plainDateStringSchema.make("2027-01-10") }
      : { status: "due", date: plainDateStringSchema.make(dueDate) },
    currency: "CZK",
    lines: [{ description: "Meeting room", price: "1450.00" }],
    provenance: { source: "admin-ui", actor: "synthetic-admin" },
  });
  const document = makeManualInvoiceDocument({
    normalized: Effect.runSync(normalizeManualInvoiceInput(input)),
    invoiceNumber: formatInvoiceNumber({ year: 2027, sequence: 14 }),
    issuedAt,
  });

  return {
    id: document.invoiceId,
    workspaceReservationId: null,
    paymentAttemptId: null,
    dotyposCustomerId: document.dotyposCustomerId,
    invoiceNumber: document.invoiceNumber,
    issuedAt,
    document,
    recordedPayment: null,
    cancellation: null,
    partialCredits: options.partialCreditAmount
      ? [
          {
            id: correctiveDocumentIdSchema.make(
              "01980000-0000-7000-8000-000000000099"
            ),
            documentNumber: formatCorrectiveDocumentNumber({
              year: 2027,
              sequence: 1,
            }),
            issuedAt,
            cause: "partial_credit",
            creditedAmount: options.partialCreditAmount,
            currency: "CZK",
          },
        ]
      : [],
    archivedAt: null,
    replacesInvoiceId: null,
    replacedByInvoiceId: null,
  };
};

describe("renderInvoiceDeliveryEmail", () => {
  test("includes localized remaining amount, due date, variable symbol, and payment-due subject for due manual invoices", async () => {
    const dueInvoice = makeManualInvoice({
      locale: "en-US",
      paid: false,
      partialCreditAmount: "450.00",
    });
    const paidInvoice = makeManualInvoice({ locale: "en-US", paid: true });

    const [dueEmail, paidEmail] = await Effect.runPromise(
      Effect.all([
        renderInvoiceDeliveryEmail({
          invoice: dueInvoice,
          audience: "customer",
        }),
        renderInvoiceDeliveryEmail({
          invoice: paidInvoice,
          audience: "customer",
        }),
      ]).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              WORKSPACE_DEPLOYMENT_STAGE: "production",
            })
          )
        )
      )
    );

    const expectedRemaining = formatInvoiceTotal(
      { amount: "1000.00", currency: "CZK" },
      "en-US"
    );
    const expectedDueDate = formatPlainDate({
      date: Temporal.PlainDate.from("2027-01-28"),
      locale: "en-US",
    });

    expect(dueEmail.subject).toContain(dueInvoice.invoiceNumber);
    expect(dueEmail.subject).not.toBe(paidEmail.subject);
    expect(dueEmail.text).toContain(expectedRemaining);
    expect(dueEmail.text).toContain("2027000014");
    expect(dueEmail.text).toContain(expectedDueDate);
    expect(paidEmail.text).not.toContain("2027000014");
    expect(paidEmail.text).not.toContain(expectedDueDate);
  });

  test("keeps payment details for overdue manual invoices and omits them once fully credited", async () => {
    const overdueInvoice = makeManualInvoice({
      locale: "cs-CZ",
      paid: false,
      dueDate: "2026-12-15",
    });
    const fullyCreditedInvoice = makeManualInvoice({
      locale: "cs-CZ",
      paid: false,
      partialCreditAmount: "1450.00",
    });

    const [overdueEmail, fullyCreditedEmail] = await Effect.runPromise(
      Effect.all([
        renderInvoiceDeliveryEmail({
          invoice: overdueInvoice,
          audience: "customer",
        }),
        renderInvoiceDeliveryEmail({
          invoice: fullyCreditedInvoice,
          audience: "customer",
        }),
      ]).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              WORKSPACE_DEPLOYMENT_STAGE: "production",
            })
          )
        )
      )
    );

    const expectedOverdueDueDate = formatPlainDate({
      date: Temporal.PlainDate.from("2026-12-15"),
      locale: "cs-CZ",
    });
    const expectedFullAmount = formatInvoiceTotal(
      { amount: "1450.00", currency: "CZK" },
      "cs-CZ"
    );

    expect(overdueEmail.subject).not.toBe(fullyCreditedEmail.subject);
    expect(overdueEmail.text).toContain(expectedFullAmount);
    expect(overdueEmail.text).toContain(expectedOverdueDueDate);
    expect(overdueEmail.text).toContain("2027000014");

    // Once fully credited, no payment is requested and no payment-due block is shown
    expect(fullyCreditedEmail.text).not.toContain("2027000014");
  });
});
