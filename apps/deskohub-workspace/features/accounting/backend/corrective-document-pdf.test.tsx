import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import {
  getLocaleDefinition,
  supportedLocales,
} from "@deskohub/i18n/locale-registry";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import type { Locale } from "@/features/i18n";
import { extractPdfText } from "@/shared/testing/pdf-text.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import {
  type CorrectiveDocument,
  formatCorrectiveDocumentNumber,
  makeCorrectiveDocument,
} from "../corrective-document";
import {
  getCorrectiveDocumentPresentation,
  getCorrectiveDocumentSettlementSentence,
} from "../corrective-document-presentation";
import {
  formatInvoiceNumber,
  type InvoiceDocument,
  isLineItemInvoiceDocument,
} from "../invoice";
import {
  makeCoworkInvoiceDocument,
  makeTestManualInvoiceDocument,
} from "../invoice.test-utils";
import { invoiceIdSchema } from "../manual-invoice";
import { renderCorrectiveDocumentPdfFile } from "./corrective-document-pdf";

const correct = (
  document: InvoiceDocument,
  cause: CorrectiveDocument["cause"] = "invoice_cancellation",
  sequence = 7,
  options?: {
    readonly recordedPayment?: {
      readonly paidOn: ReturnType<typeof plainDateStringSchema.make>;
    } | null;
    readonly partialCreditAmount?: string;
    readonly priorPartialCredits?: readonly {
      readonly documentNumber: ReturnType<
        typeof formatCorrectiveDocumentNumber
      >;
      readonly creditedAmount: string;
    }[];
  }
) =>
  makeCorrectiveDocument({
    invoice: {
      id: invoiceIdSchema.make("018f47d2-8f7c-7c5e-9f9a-6ef21f90cb99"),
      document,
      recordedPayment: options?.recordedPayment ?? null,
    },
    cause,
    actor: {
      source: "admin-ui",
      administrator: {
        accountId: customerAccountIdSchema.make("synthetic-administrator"),
        email: testEmailAddress("corrective-document-pdf-admin"),
      },
    },
    documentNumber: formatCorrectiveDocumentNumber({ year: 2026, sequence }),
    issuedAt: Temporal.Instant.from("2026-11-15T10:00:00Z"),
    ...(options?.partialCreditAmount !== undefined && {
      partialCreditAmount: options.partialCreditAmount,
    }),
    ...(options?.priorPartialCredits !== undefined && {
      priorPartialCredits: options.priorPartialCredits,
    }),
  });

const paidManual = (locale: Locale) =>
  makeTestManualInvoiceDocument(locale, "450", {
    status: "paid",
    date: plainDateStringSchema.make("2026-08-20"),
  });

const documents = supportedLocales.flatMap((locale) => [
  {
    name: `${locale} reservation, paid`,
    document: correct(
      makeCoworkInvoiceDocument(locale, { businessBuyer: true }),
      "reservation_cancellation"
    ),
    settlement: "refund_due" as const,
  },
  {
    name: `${locale} manual, unpaid`,
    document: correct(makeTestManualInvoiceDocument(locale)),
    settlement: "nothing_due" as const,
  },
  {
    name: `${locale} manual, paid`,
    document: correct(paidManual(locale)),
    settlement: "refund_due" as const,
  },
]);

const render = (document: CorrectiveDocument) =>
  Effect.runPromise(renderCorrectiveDocumentPdfFile(document));

describe("corrective document PDF", () => {
  test.each(documents)(
    "renders $name from the stored document",
    async ({ document, settlement }) => {
      const file = await render(document);
      const { pageCount, text } = await extractPdfText(file.bytes);
      const presentation = getCorrectiveDocumentPresentation(document);

      expect(document.settlement).toBe(settlement);
      expect(file.fileName).toBe(`${document.documentNumber}.pdf`);
      expect(Buffer.from(file.bytes.subarray(0, 5)).toString()).toBe("%PDF-");
      expect(pageCount).toBe(1);
      for (const shown of [
        document.documentNumber,
        document.correctedInvoice.invoiceNumber,
        presentation.total,
      ]) {
        expect(text).toContain(shown);
      }
      // The shared accounting-document font covers Latin script only; the
      // invoice PDF has the same limit for Cyrillic, Vietnamese and Devanagari.
      if (getLocaleDefinition(document.locale).script !== "latin") return;
      for (const shown of [
        presentation.title,
        presentation.reference,
        document.documentNumber,
        document.correctedInvoice.invoiceNumber,
        document.buyer.legalName,
        ...document.lines.map((line) => line.description),
        ...presentation.lines.map((line) => line.amount),
        presentation.total,
        presentation.settlement,
        ...(presentation.vatStatement === undefined
          ? []
          : [presentation.vatStatement]),
        ...presentation.factColumns.flat().map((fact) => fact.value),
      ]) {
        expect(text).toContain(shown);
      }
    }
  );

  test("prints the VAT statement only for the status the corrected invoice was issued under", async () => {
    const invoice = makeCoworkInvoiceDocument("cs-CZ");
    const textOf = async (
      vatStatus: InvoiceDocument["supplier"]["vatStatus"]
    ) =>
      (
        await extractPdfText(
          (
            await render(
              correct({
                ...invoice,
                supplier: { ...invoice.supplier, vatStatus },
              })
            )
          ).bytes
        )
      ).text;
    const statement = getCorrectiveDocumentPresentation(
      correct(invoice)
    ).vatStatement;

    expect(invoice.supplier.vatStatus).toBe("not-vat-payer");
    expect(statement).toBeDefined();
    expect(await textOf("not-vat-payer")).toContain(statement ?? "");
    expect(
      getCorrectiveDocumentPresentation(
        correct({
          ...invoice,
          supplier: { ...invoice.supplier, vatStatus: "vat-payer" },
        })
      ).vatStatement
    ).toBeUndefined();
    expect(await textOf("vat-payer")).not.toContain(statement ?? "");
  });

  test("states a different settlement for a refund and for nothing due", () => {
    const [refund, nothingDue] = [
      correct(paidManual("cs-CZ")),
      correct(makeTestManualInvoiceDocument("cs-CZ")),
    ];

    expect(refund.settlement).toBe("refund_due");
    expect(nothingDue.settlement).toBe("nothing_due");
    expect(getCorrectiveDocumentSettlementSentence(refund)).not.toBe(
      getCorrectiveDocumentSettlementSentence(nothingDue)
    );
  });

  test("owes a refund on partial credits and remaining-balance cancellations of an invoice marked paid by staff, and nothing due before payment", async () => {
    const unpaidManual = makeTestManualInvoiceDocument("en-US", "1000.00");
    const recordedPayment = {
      paidOn: plainDateStringSchema.make("2026-09-10"),
    };
    const unpaidPartial = correct(unpaidManual, "partial_credit", 11, {
      partialCreditAmount: "300.00",
    });
    const paidPartial = correct(unpaidManual, "partial_credit", 12, {
      recordedPayment,
      partialCreditAmount: "300.00",
    });
    const remainingCancel = correct(unpaidManual, "invoice_cancellation", 13, {
      recordedPayment,
      priorPartialCredits: [
        {
          documentNumber: formatCorrectiveDocumentNumber({
            year: 2026,
            sequence: 12,
          }),
          creditedAmount: "300.00",
        },
      ],
    });

    expect(unpaidPartial.settlement).toBe("nothing_due");
    expect(unpaidPartial.total).toBe("-300");
    expect(paidPartial.settlement).toBe("refund_due");
    expect(paidPartial.total).toBe("-300");
    expect(remainingCancel.settlement).toBe("refund_due");
    expect(remainingCancel.total).toBe("-700");

    for (const doc of [unpaidPartial, paidPartial, remainingCancel]) {
      const { bytes } = await render(doc);
      const parsed = await extractPdfText(bytes);
      expect(parsed.pageCount).toBe(1);
      expect(parsed.text).toContain(doc.documentNumber);
      expect(parsed.text).toContain(
        getCorrectiveDocumentSettlementSentence(doc)
      );
    }
  });

  test("prints every amount negated", () => {
    const presentation = getCorrectiveDocumentPresentation(
      correct(paidManual("en-US"))
    );

    for (const amount of [
      ...presentation.lines.map((line) => line.amount),
      presentation.total,
    ]) {
      expect(amount.startsWith("−")).toBe(true);
    }
  });

  test("names the cause in the document", () => {
    const [invoiceCause, reservationCause] = (
      ["invoice_cancellation", "reservation_cancellation"] as const
    ).map(
      (cause) =>
        getCorrectiveDocumentPresentation(
          correct(makeCoworkInvoiceDocument("cs-CZ"), cause)
        ).factColumns[1][1].value
    );

    expect(invoiceCause).not.toBe(reservationCause);
  });

  test("renders the same content on repeat renders", async () => {
    const document = correct(paidManual("cs-CZ"));
    const [first, second] = await Promise.all([
      render(document),
      render(document),
    ]);

    await expect(extractPdfText(first.bytes)).resolves.toEqual(
      await extractPdfText(second.bytes)
    );
  });

  test("preserves both numbers on different credit notes rendered in sequence and together", async () => {
    const cases = [
      { sequence: 1, invoice: paidManual("en-US") },
      {
        sequence: 7,
        invoice: makeTestManualInvoiceDocument("en-US", "7890.25"),
      },
      {
        sequence: 97,
        invoice: makeCoworkInvoiceDocument("cs-CZ", { businessBuyer: true }),
      },
    ].map(({ sequence, invoice }) =>
      correct(
        {
          ...invoice,
          invoiceNumber: formatInvoiceNumber({ year: 2026, sequence }),
        },
        isLineItemInvoiceDocument(invoice)
          ? "invoice_cancellation"
          : "reservation_cancellation",
        sequence
      )
    );

    const check = async (document: CorrectiveDocument) => {
      const file = await render(document);
      const { pageCount, text } = await extractPdfText(file.bytes);
      expect(pageCount).toBe(1);
      expect(text).toContain(document.documentNumber);
      expect(text).toContain(document.correctedInvoice.invoiceNumber);
      expect(text).toContain(getCorrectiveDocumentPresentation(document).total);
      expect(text).toContain(document.buyer.legalName);
      for (const other of cases) {
        if (other !== document) {
          expect(text).not.toContain(other.documentNumber);
          expect(text).not.toContain(other.correctedInvoice.invoiceNumber);
        }
      }
    };
    for (const document of cases) await check(document);
    await Promise.all(cases.map(check));
  });
});
