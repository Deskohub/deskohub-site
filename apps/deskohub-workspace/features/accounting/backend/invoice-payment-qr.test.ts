import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { getInvoicePaymentRequest } from "@deskohub/workspace-backend/features/accounting/backend/invoice-payment-qr";
import { Effect, Schema } from "effect";
import { correctiveDocumentNumberSchema } from "@/features/accounting/corrective-document";
import {
  formatInvoiceNumber,
  makeManualInvoiceDocument,
} from "@/features/accounting/invoice";
import {
  manualInvoiceInputSchema,
  normalizeManualInvoiceInput,
} from "@/features/accounting/manual-invoice";

const makeDocument = async (
  price: string,
  payment: (typeof manualInvoiceInputSchema.Type)["payment"] = {
    status: "due",
    date: "2026-09-01",
  }
) => {
  const input = Schema.decodeUnknownSync(manualInvoiceInputSchema)({
    invoiceId: "018f47d2-8f7c-7c5e-9f9a-6ef21f90cb23",
    dotyposCustomerId: "synthetic-customer",
    buyer: {
      kind: "person",
      legalName: "Ada Lovelace",
      address: {
        line1: "Synthetic 1",
        city: "Praha",
        postalCode: "100 00",
        country: "CZ",
      },
    },
    deliveryEmail: testEmailAddress("invoice"),
    locale: "cs-CZ",
    serviceDate: "2026-08-18",
    payment,
    currency: "CZK",
    variableSymbol: "42",
    lines: [{ description: "Pronájem prostoru", price }],
    provenance: { source: "admin-ui", actor: "synthetic-admin" },
  });
  return makeManualInvoiceDocument({
    normalized: await Effect.runPromise(normalizeManualInvoiceInput(input)),
    invoiceNumber: formatInvoiceNumber({ year: 2026, sequence: 42 }),
    issuedAt: Temporal.Instant.from("2026-08-18T12:00:00Z"),
  });
};

describe("invoice payment QR", () => {
  test("generates the ČBA SPAYD payload and QR from configured bank details", async () => {
    const payment = await Effect.runPromise(
      getInvoicePaymentRequest(await makeDocument("450"))
    );
    expect(payment?.qrPayload).toBe(
      "SPD*1.0*ACC:CZ0620100000002303459272*AM:450.00*CC:CZK*DT:20260901*MSG:FAKTURA WS-FV-2026-000042*X-VS:42"
    );
    expect(payment?.qrCode?.subarray(1, 4).toString()).toBe("PNG");
  });

  test("keeps textual details but omits QR beyond the SPAYD amount ceiling", async () => {
    const payment = await Effect.runPromise(
      getInvoicePaymentRequest(await makeDocument("10000000"), null)
    );
    expect(payment?.amount).toBe("10000000.00");
    expect(payment?.qrPayload).toBeNull();
    expect(payment?.qrCode).toBeNull();
  });

  test("uses the remaining amount after partial credits in payment details and SPAYD QR", async () => {
    const document = await makeDocument("1000.00");
    const payment = await Effect.runPromise(
      getInvoicePaymentRequest(document, null, [
        {
          documentNumber:
            correctiveDocumentNumberSchema.make("WS-OD-2026-000001"),
          creditedAmount: "200.00",
          currency: "CZK",
        },
        {
          documentNumber:
            correctiveDocumentNumberSchema.make("WS-OD-2026-000002"),
          creditedAmount: "150.50",
          currency: "CZK",
        },
      ])
    );
    expect(payment?.amount).toBe("649.50");
    expect(payment?.qrPayload).toBe(
      "SPD*1.0*ACC:CZ0620100000002303459272*AM:649.50*CC:CZK*DT:20260901*MSG:FAKTURA WS-FV-2026-000042*X-VS:42"
    );
    expect(payment?.qrCode?.subarray(1, 4).toString()).toBe("PNG");
  });

  test("returns no payment request or QR when partial credits cover the full invoice", async () => {
    const document = await makeDocument("1000.00");
    const payment = await Effect.runPromise(
      getInvoicePaymentRequest(document, null, [
        {
          documentNumber:
            correctiveDocumentNumberSchema.make("WS-OD-2026-000001"),
          creditedAmount: "1000.00",
          currency: "CZK",
        },
      ])
    );
    expect(payment).toBeNull();
  });
});
