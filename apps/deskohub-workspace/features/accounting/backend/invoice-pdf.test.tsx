import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  getLocaleDefinition,
  supportedLocales,
} from "@deskohub/i18n/locale-registry";
import { makePreviewHosts } from "@deskohub/workspace-backend/features/accounting/backend/preview-invoice-hosts.test-utils";
import type { WorkspaceCurrencyCode } from "@deskohub/workspace-domain/shared/money/currencies";
import { Effect } from "effect";
import { m } from "@/features/i18n";
import { extractPdfText } from "@/shared/testing/pdf-text.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { correctiveDocumentNumberSchema } from "../corrective-document";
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

  const partialCredit = {
    documentNumber: correctiveDocumentNumberSchema.make("WS-OD-2026-000015"),
    creditedAmount: "300.00",
    currency: "CZK",
  };

  test.each(supportedLocales)(
    "renders a partially credited invoice in %s with credited deduction, remaining due before payment, and remaining paid after payment",
    async (locale) => {
      const document = makeTestManualInvoiceDocument(locale, "1000.00");
      const unpaidPresentation = getInvoicePresentation(document, null, [
        partialCredit,
      ]);
      expect(unpaidPresentation.creditSummary).toEqual({
        issuedTotalLabel: m.invoiceManualTotal({}, { locale }),
        issuedTotal: "1000.00 CZK",
        credits: [
          {
            label: m.invoicePartialCreditDeduction(
              { documentNumber: partialCredit.documentNumber },
              { locale }
            ),
            amount: "−300.00 CZK",
          },
        ],
      });
      expect(unpaidPresentation.totalLabel).toBe(
        m.invoiceManualTotalDue({}, { locale })
      );
      expect(unpaidPresentation.total).toBe("700.00 CZK");

      const paidPresentation = getInvoicePresentation(document, { paidOn }, [
        partialCredit,
      ]);
      expect(paidPresentation.totalLabel).toBe(
        m.invoiceTotalPaidLabel({}, { locale })
      );
      expect(paidPresentation.total).toBe("700.00 CZK");

      const unpaidBuffer = await Effect.runPromise(
        renderInvoicePdf(document, null, [partialCredit])
      );
      const unpaid = await extractPdfText(unpaidBuffer);
      expectSinglePagePdf(unpaidBuffer, unpaid.pageCount);
      expect(unpaid.text).toContain("1000.00 CZK");
      expect(unpaid.text).toContain(partialCredit.documentNumber);
      expect(unpaid.text).toContain("−300.00 CZK");
      expect(unpaid.text).toContain("700.00 CZK");
      expect(unpaid.text).toContain("IBAN:");

      const paidBuffer = await Effect.runPromise(
        renderInvoicePdf(document, { paidOn }, [partialCredit])
      );
      const paid = await extractPdfText(paidBuffer);
      expectSinglePagePdf(paidBuffer, paid.pageCount);
      expect(paid.text).toContain("1000.00 CZK");
      expect(paid.text).toContain(partialCredit.documentNumber);
      expect(paid.text).toContain("−300.00 CZK");
      expect(paid.text).toContain("700.00 CZK");
      expect(paid.text).not.toContain("IBAN:");

      // The shared accounting-document font covers Latin script only.
      if (getLocaleDefinition(locale).script !== "latin") return;
      expect(unpaid.text).toContain(
        `${m.invoiceManualTotalDue({}, { locale })} 700.00 CZK`
      );
      expect(unpaid.text).toContain(
        `${m.invoiceAmountLabel({}, { locale })}: 700.00 CZK`
      );
      expect(unpaid.text).not.toContain(
        `${m.invoiceManualTotalDue({}, { locale })} 1000.00 CZK`
      );
      expect(paid.text).toContain(
        `${m.invoiceTotalPaidLabel({}, { locale })} 700.00 CZK`
      );
      expect(paid.text).not.toContain(
        `${m.invoiceTotalPaidLabel({}, { locale })} 1000.00 CZK`
      );
      expect(paid.text).not.toContain(
        m.invoicePaymentRequestHeading({}, { locale })
      );
    }
  );

  test("omits payment instructions when partial credits cover the full invoice", async () => {
    const document = makeTestManualInvoiceDocument("en-US", "1000.00");
    const buffer = await Effect.runPromise(
      renderInvoicePdf(document, null, [
        { ...partialCredit, creditedAmount: "1000.00" },
      ])
    );
    const { pageCount, text } = await extractPdfText(buffer);
    expectSinglePagePdf(buffer, pageCount);
    expect(text).toContain("1000.00 CZK");
    expect(text).toContain(partialCredit.documentNumber);
    expect(text).toContain("0.00 CZK");
    expect(text).not.toContain("Payment details");
  });

  test("suppresses payment instructions in due invoice PDFs on installed preview hosts while keeping balances, due dates, and ordinary output unchanged", async () => {
    const document = makeTestManualInvoiceDocument("cs-CZ", "1000.00");
    const presentation = getInvoicePresentation(document, null, [
      partialCredit,
    ]);
    const dueDateFact = presentation.factColumns
      .flat()
      .find(
        (fact) =>
          fact?.label === m.invoiceManualDueDate({}, { locale: "cs-CZ" })
      );
    expect(dueDateFact !== undefined).toBe(true);

    const { installedHosts, container, schedule } = await makePreviewHosts();
    const ordinaryBeforeBuffer = await Effect.runPromise(
      renderInvoicePdf(document, null, [partialCredit])
    );
    const ordinaryBefore = await extractPdfText(ordinaryBeforeBuffer);
    expectSinglePagePdf(ordinaryBeforeBuffer, ordinaryBefore.pageCount);
    expect(
      hasPaymentInstructions(ordinaryBefore.text, "cs-CZ", document.currency)
    ).toBe(true);
    expect(hasEmbeddedImage(ordinaryBeforeBuffer)).toBe(true);

    const expectSuppressedDueDocument = (buffer: Buffer, text: string) => {
      expect(hasPaymentInstructions(text, "cs-CZ", document.currency)).toBe(
        false
      );
      expect(hasEmbeddedImage(buffer)).toBe(false);
      expect(text.includes(document.invoiceNumber)).toBe(true);
      expect(text.includes("One-off space rental")).toBe(true);
      expect(
        text.includes(
          m
            .invoiceManualUnpaid({}, { locale: "cs-CZ" })
            .toLocaleUpperCase("cs-CZ")
        )
      ).toBe(true);
      expect(
        text.includes(
          m
            .invoiceManualDueDate({}, { locale: "cs-CZ" })
            .toLocaleUpperCase("cs-CZ")
        )
      ).toBe(true);
      expect(dueDateFact != null && text.includes(dueDateFact.value)).toBe(
        true
      );
      expect(text.includes("1000.00 CZK")).toBe(true);
      expect(text.includes(partialCredit.documentNumber)).toBe(true);
      expect(text.includes("−300.00 CZK")).toBe(true);
      expect(
        text.includes(
          `${m.invoiceManualTotalDue({}, { locale: "cs-CZ" })} 700.00 CZK`
        )
      ).toBe(true);
    };

    const plainDueDocument = makeTestManualInvoiceDocument("cs-CZ");
    const plainDueBuffer = await Effect.runPromise(
      renderInvoicePdf(plainDueDocument, null).pipe(Effect.provide(container))
    );
    const plainDue = await extractPdfText(plainDueBuffer);
    expectSinglePagePdf(plainDueBuffer, plainDue.pageCount);
    expect(
      hasPaymentInstructions(plainDue.text, "cs-CZ", plainDueDocument.currency)
    ).toBe(false);
    expect(hasEmbeddedImage(plainDueBuffer)).toBe(false);
    expect(plainDue.text.includes(plainDueDocument.invoiceNumber)).toBe(true);
    expect(
      plainDue.text.includes(
        m
          .invoiceManualUnpaid({}, { locale: "cs-CZ" })
          .toLocaleUpperCase("cs-CZ")
      )
    ).toBe(true);
    expect(
      dueDateFact != null && plainDue.text.includes(dueDateFact.value)
    ).toBe(true);
    expect(
      plainDue.text.includes(
        `${m.invoiceManualTotalDue({}, { locale: "cs-CZ" })} 450.00 CZK`
      )
    ).toBe(true);

    for (const host of installedHosts) {
      const buffer = await Effect.runPromise(
        renderInvoicePdf(document, null, [partialCredit]).pipe(
          Effect.provide(host)
        )
      );
      const parsed = await extractPdfText(buffer);
      expectSinglePagePdf(buffer, parsed.pageCount);
      expectSuppressedDueDocument(buffer, parsed.text);
    }

    const interleaved = await Promise.all(
      schedule.map(async (entry) => {
        const buffer = await Effect.runPromise(
          renderInvoicePdf(document, null, [partialCredit]).pipe(
            Effect.provide(entry.layer)
          )
        );
        const parsed = await extractPdfText(buffer);
        return { installed: entry.installed, buffer, parsed };
      })
    );

    for (const entry of interleaved) {
      expectSinglePagePdf(entry.buffer, entry.parsed.pageCount);
      if (entry.installed) {
        expectSuppressedDueDocument(entry.buffer, entry.parsed.text);
      } else {
        expect(entry.parsed.text === ordinaryBefore.text).toBe(true);
        expect(
          hasPaymentInstructions(entry.parsed.text, "cs-CZ", document.currency)
        ).toBe(true);
        expect(hasEmbeddedImage(entry.buffer)).toBe(true);
      }
    }

    const ordinaryAfterBuffer = await Effect.runPromise(
      renderInvoicePdf(document, null, [partialCredit])
    );
    const ordinaryAfter = await extractPdfText(ordinaryAfterBuffer);
    expectSinglePagePdf(ordinaryAfterBuffer, ordinaryAfter.pageCount);
    expect(ordinaryAfter.text === ordinaryBefore.text).toBe(true);
    expect(
      hasPaymentInstructions(ordinaryAfter.text, "cs-CZ", document.currency)
    ).toBe(true);
    expect(hasEmbeddedImage(ordinaryAfterBuffer)).toBe(true);
  });
});

const hasPaymentInstructions = (
  text: string,
  locale: "cs-CZ" | "en-US",
  currency: WorkspaceCurrencyCode
) => {
  const account = findInvoicePaymentAccount(currency);
  const heading = m.invoicePaymentRequestHeading({}, { locale });
  const accountLabel = `${m.invoicePaymentRequestAccount({}, { locale })}:`;
  const ibanLabel = `${m.invoicePaymentRequestIban({}, { locale })}:`;
  return (
    text.includes(heading) ||
    text.includes(accountLabel) ||
    text.includes(ibanLabel) ||
    text.includes("BIC:") ||
    (account !== undefined &&
      (text.includes(account.accountNumber) ||
        text.includes(account.iban) ||
        text.includes(account.bic)))
  );
};

const hasEmbeddedImage = (buffer: Buffer) => buffer.includes("/Subtype /Image");

const expectSinglePagePdf = (buffer: Buffer, pageCount: number) => {
  expect(buffer.subarray(0, 5).toString()).toBe("%PDF-");
  expect(buffer.subarray(-32).toString()).toContain("%%EOF");
  expect(pageCount).toBe(1);
};
