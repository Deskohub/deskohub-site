import { describe, expect, spyOn, test } from "bun:test";
import * as qrCode from "@deskohub/qr-code";
import { testEmailAddress } from "@deskohub/test-email";
import { getInvoicePaymentRequest } from "@deskohub/workspace-backend/features/accounting/backend/invoice-payment-qr";
import { makePreviewHosts } from "@deskohub/workspace-backend/features/accounting/backend/preview-invoice-hosts.test-utils";
import * as backendManualInvoice from "@deskohub/workspace-backend/features/accounting/manual-invoice";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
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
    date: plainDateStringSchema.make("2026-09-01"),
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
      getInvoicePaymentRequest(await makeDocument("450"), null)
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

  test("suppresses payment requests before account lookup or QR creation for installed preview markers, leaving ordinary hosts unchanged", async () => {
    const document = await makeDocument("450");
    const { installedHosts, ordinaryPreviewStageHost } =
      await makePreviewHosts();

    const ordinaryBefore = await Effect.runPromise(
      getInvoicePaymentRequest(document, null)
    );
    expect(ordinaryBefore !== null).toBe(true);
    expect(ordinaryBefore?.amount).toBe("450.00");
    expect(ordinaryBefore?.currency).toBe("CZK");
    expect(ordinaryBefore?.variableSymbol === "42").toBe(true);
    expect(ordinaryBefore?.dueDate).toBe(
      plainDateStringSchema.make("2026-09-01")
    );
    expect(ordinaryBefore?.qrPayload?.startsWith("SPD*1.0*ACC:")).toBe(true);
    expect(ordinaryBefore?.qrCode?.subarray(1, 4).toString()).toBe("PNG");

    const ordinaryWithStage = await Effect.runPromise(
      getInvoicePaymentRequest(document, null).pipe(
        Effect.provide(ordinaryPreviewStageHost)
      )
    );
    expect(ordinaryWithStage !== null).toBe(true);
    expect(ordinaryWithStage?.qrPayload === ordinaryBefore?.qrPayload).toBe(
      true
    );

    const accountLookupSpy = spyOn(
      backendManualInvoice,
      "findInvoicePaymentAccount"
    );
    const qrGenerationSpy = spyOn(qrCode, "generateQrCodePngBuffer");
    let ordinaryAfter: typeof ordinaryBefore;
    try {
      for (const host of installedHosts) {
        accountLookupSpy.mockClear();
        qrGenerationSpy.mockClear();

        const payment = await Effect.runPromise(
          getInvoicePaymentRequest(document, null).pipe(Effect.provide(host))
        );
        expect(payment === null).toBe(true);
        expect(accountLookupSpy).toHaveBeenCalledTimes(0);
        expect(qrGenerationSpy).toHaveBeenCalledTimes(0);
      }

      accountLookupSpy.mockClear();
      qrGenerationSpy.mockClear();
      ordinaryAfter = await Effect.runPromise(
        getInvoicePaymentRequest(document, null)
      );
      expect(accountLookupSpy).toHaveBeenCalledTimes(1);
      expect(qrGenerationSpy).toHaveBeenCalledTimes(1);
    } finally {
      accountLookupSpy.mockRestore();
      qrGenerationSpy.mockRestore();
    }

    expect(ordinaryAfter !== null).toBe(true);
    expect(ordinaryAfter?.amount).toBe("450.00");
    expect(ordinaryAfter?.qrPayload === ordinaryBefore?.qrPayload).toBe(true);
    expect(ordinaryAfter?.qrCode?.subarray(1, 4).toString()).toBe("PNG");
  });

  test("keeps ordinary and installed preview hosts isolated when interleaved", async () => {
    const document = await makeDocument("1000.00");
    const partialCredits = [
      {
        documentNumber:
          correctiveDocumentNumberSchema.make("WS-OD-2026-000001"),
        creditedAmount: "200.00",
        currency: "CZK",
      },
    ] as const;
    const { schedule } = await makePreviewHosts();

    const baseline = await Effect.runPromise(
      getInvoicePaymentRequest(document, null, partialCredits)
    );
    expect(baseline !== null).toBe(true);
    expect(baseline?.amount).toBe("800.00");

    const results = await Promise.all(
      schedule.map(async (entry) => ({
        installed: entry.installed,
        payment: await Effect.runPromise(
          getInvoicePaymentRequest(document, null, partialCredits).pipe(
            Effect.provide(entry.layer)
          )
        ),
      }))
    );

    for (const result of results) {
      if (result.installed) {
        expect(result.payment === null).toBe(true);
      } else {
        expect(result.payment !== null).toBe(true);
        expect(result.payment?.amount).toBe("800.00");
        expect(result.payment?.qrPayload === baseline?.qrPayload).toBe(true);
        expect(result.payment?.qrCode?.subarray(1, 4).toString()).toBe("PNG");
      }
    }
  });
});
