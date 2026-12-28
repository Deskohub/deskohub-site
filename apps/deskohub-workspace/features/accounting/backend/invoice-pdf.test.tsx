import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { m } from "@/features/i18n";
import { extractPdfText } from "@/shared/testing/pdf-text.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { formatInvoiceNumber, type InvoiceDocument } from "../invoice";
import {
  makeCoworkInvoiceDocument,
  makeTestManualInvoiceDocument,
} from "../invoice.test-utils";
import { getInvoicePresentation } from "../invoice-presentation";
import { findInvoicePaymentAccount } from "../manual-invoice";
import { renderInvoicePdf } from "./invoice-pdf";

describe("invoice PDF", () => {
  // Sequence 1 uses the digit 7 in the payment date before sequence 7
  // needs it in the invoice number. Keep both renders in the same process.
  const paidInvoice = (sequence: number, price = "1234.50") => ({
    ...makeTestManualInvoiceDocument("en-US", price, {
      status: "paid",
      date: plainDateStringSchema.make("2026-12-27"),
    }),
    invoiceNumber: formatInvoiceNumber({ year: 2026, sequence }),
  });

  const checkInvoice = async (
    document: InvoiceDocument,
    cases: readonly InvoiceDocument[]
  ) => {
    const buffer = await Effect.runPromise(renderInvoicePdf(document, null));
    const { pageCount, text } = await extractPdfText(buffer);
    expectSinglePagePdf(buffer, pageCount);
    expect(text).toContain(document.invoiceNumber);
    expect(text).toContain(
      getInvoicePresentation(document, null).total.replaceAll(/\s+/g, " ")
    );
    expect(text).toContain(document.buyer.legalName.normalize("NFKC"));
    // A reader may expand ligatures even if the embedded mapping is wrong.
    const raw = await extractPdfText(buffer, { disableNormalization: true });
    expect(raw.text).toContain(document.buyer.legalName);
    for (const other of cases) {
      if (other !== document) expect(text).not.toContain(other.invoiceNumber);
    }
  };

  test("keeps numbers and buyer names searchable after a different invoice", async () => {
    const business = makeCoworkInvoiceDocument("cs-CZ", {
      businessBuyer: true,
    });
    const english = makeTestManualInvoiceDocument("en-US", "6543.25");
    const cases = [
      paidInvoice(1),
      paidInvoice(7),
      {
        ...business,
        invoiceNumber: formatInvoiceNumber({ year: 2026, sequence: 97 }),
      },
      {
        ...english,
        buyer: { ...english.buyer, legalName: "Zdenek Cerny Office" },
      },
      {
        ...english,
        invoiceNumber: formatInvoiceNumber({ year: 2026, sequence: 879 }),
        buyer: { ...english.buyer, legalName: "Case \uFB01le" },
      },
    ];

    for (const document of cases) await checkInvoice(document, cases);
  });

  test("keeps concurrent invoices distinct when they share the same font", async () => {
    const cases = [
      paidInvoice(1),
      paidInvoice(7, "7890.25"),
      {
        ...makeTestManualInvoiceDocument("cs-CZ", "9876.50"),
        invoiceNumber: formatInvoiceNumber({ year: 2026, sequence: 97 }),
      },
      {
        ...makeCoworkInvoiceDocument("cs-CZ", { businessBuyer: true }),
        invoiceNumber: formatInvoiceNumber({ year: 2026, sequence: 879 }),
      },
    ];
    await Promise.all(cases.map((document) => checkInvoice(document, cases)));
  });

  test("renders a Czech business invoice with glyphs from the local font", async () => {
    const document = makeCoworkInvoiceDocument("cs-CZ", {
      businessBuyer: true,
    });
    const buffer = await Effect.runPromise(renderInvoicePdf(document, null));
    const parsed = await extractPdfText(buffer);

    expectSinglePagePdf(buffer, parsed.pageCount);
    expect(parsed.text).toContain(document.invoiceNumber);
    expect(parsed.text).toContain("Žluťoučký kůň s.r.o.");
    expect(parsed.text).toContain("Příčná 12");
    for (const line of getInvoicePresentation(document, null).lines) {
      expect(parsed.text).toContain(line.description);
    }
  });

  test("renders the payment account block of an unpaid manual invoice", async () => {
    const document = makeTestManualInvoiceDocument("cs-CZ");
    const buffer = await Effect.runPromise(renderInvoicePdf(document, null));
    const parsed = await extractPdfText(buffer);

    expectSinglePagePdf(buffer, parsed.pageCount);
    expect(parsed.text).toContain(document.invoiceNumber);
    expect(parsed.text).toContain("One-off space rental");
    expect(parsed.text).toContain(
      `${m.invoicePaymentRequestAccount({}, { locale: "cs-CZ" })}: ${
        findInvoicePaymentAccount(document.currency)?.accountNumber
      }`
    );
  });

  // Issued invoices are re-rendered on demand instead of stored, so the same
  // issued document must always yield the same content, also when renders
  // share the registered font concurrently.
  test("preserves the same extracted presentation across repeat renders", async () => {
    const document = makeCoworkInvoiceDocument("cs-CZ", {
      businessBuyer: true,
    });
    const [first, second] = await Promise.all([
      Effect.runPromise(renderInvoicePdf(document, null)),
      Effect.runPromise(renderInvoicePdf(document, null)),
    ]);

    await expect(extractPdfText(first)).resolves.toEqual(
      await extractPdfText(second)
    );
  });

  test("prints the VAT statement only for the status the invoice was issued under", async () => {
    const document = makeCoworkInvoiceDocument("cs-CZ");
    const statement = m.invoiceNonVatPayerStatement({}, { locale: "cs-CZ" });
    const textOf = async (vatStatus: typeof document.supplier.vatStatus) =>
      (
        await extractPdfText(
          await Effect.runPromise(
            renderInvoicePdf(
              {
                ...document,
                supplier: { ...document.supplier, vatStatus },
              },
              null
            )
          )
        )
      ).text;

    expect(await textOf("not-vat-payer")).toContain(statement);
    expect(await textOf("vat-payer")).not.toContain(statement);
  });

  const paidOn = plainDateStringSchema.make("2026-08-20");
  test.each([
    {
      issued: "issued as paid",
      document: makeTestManualInvoiceDocument("cs-CZ", "450", {
        status: "paid",
        date: paidOn,
      }),
      recordedPayment: null,
    },
    {
      issued: "recorded as paid later",
      document: makeTestManualInvoiceDocument("cs-CZ", "450"),
      recordedPayment: { paidOn },
    },
  ])(
    "renders a manual invoice $issued without payment instructions",
    async ({ document, recordedPayment }) => {
      const { text } = await extractPdfText(
        await Effect.runPromise(renderInvoicePdf(document, recordedPayment))
      );

      expect(text).toContain("UHRAZENO");
      expect(text).toContain("DATUM ÚHRADY");
      expect(text).not.toContain("Platební údaje");
    }
  );
});

const expectSinglePagePdf = (buffer: Buffer, pageCount: number) => {
  expect(buffer.subarray(0, 5).toString()).toBe("%PDF-");
  expect(buffer.subarray(-32).toString()).toContain("%%EOF");
  expect(pageCount).toBe(1);
};
