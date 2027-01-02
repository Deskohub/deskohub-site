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
    readonly actor?: Parameters<typeof makeCorrectiveDocument>[0]["actor"];
    readonly issuedAt?: Temporal.Instant;
    readonly eventAt?: Temporal.Instant;
    readonly refundedAt?: Temporal.Instant;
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
    actor: options?.actor ?? {
      source: "admin-ui",
      administrator: {
        accountId: customerAccountIdSchema.make("synthetic-administrator"),
        email: testEmailAddress("corrective-document-pdf-admin"),
      },
    },
    documentNumber: formatCorrectiveDocumentNumber({ year: 2026, sequence }),
    issuedAt:
      options?.issuedAt ?? Temporal.Instant.from("2026-11-15T10:00:00Z"),
    ...(options?.eventAt !== undefined && { eventAt: options.eventAt }),
    ...(options?.refundedAt !== undefined && {
      refundedAt: options.refundedAt,
    }),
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

/** The text as `extractPdfText` returns it, with plain spaces. */
const printed = (value: string) => value.replaceAll(/\s+/g, " ");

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
        expect(text).toContain(printed(shown));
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
        expect(text).toContain(printed(shown));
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
        printed(getCorrectiveDocumentSettlementSentence(doc))
      );
    }
  });

  test.each(
    supportedLocales.flatMap((locale) => [
      {
        name: `${locale} partial credit, unpaid manual`,
        document: correct(
          makeTestManualInvoiceDocument(locale, "1000.00"),
          "partial_credit",
          21,
          { partialCreditAmount: "125.50" }
        ),
        expectedKind: "invoice-partial-credit" as const,
        expectedTotal: "-125.5",
        expectedSettlement: "nothing_due" as const,
      },
      {
        name: `${locale} partial credit, paid manual`,
        document: correct(paidManual(locale), "partial_credit", 22, {
          partialCreditAmount: "125.50",
        }),
        expectedKind: "invoice-partial-credit" as const,
        expectedTotal: "-125.5",
        expectedSettlement: "refund_due" as const,
      },
      {
        name: `${locale} partial credit, customer withdrawal`,
        document: correct(
          makeCoworkInvoiceDocument(locale, { businessBuyer: true }),
          "customer_withdrawal",
          23,
          {
            actor: { source: "customer-withdrawal" },
            partialCreditAmount: "100.00",
          }
        ),
        expectedKind: "invoice-partial-credit" as const,
        expectedTotal: "-100",
        expectedSettlement: "refund_due" as const,
      },
    ])
  )(
    "renders partial-credit variant ($name) with negated amount and matching settlement",
    async ({ document, expectedKind, expectedSettlement, expectedTotal }) => {
      const file = await render(document);
      const { pageCount, text } = await extractPdfText(file.bytes);
      const presentation = getCorrectiveDocumentPresentation(document);

      expect(document.documentKind).toBe(expectedKind);
      expect(document.total).toBe(expectedTotal);
      expect(document.lines).toHaveLength(1);
      expect(document.lines[0]?.amount).toBe(expectedTotal);
      expect(document.settlement).toBe(expectedSettlement);
      expect(presentation.total.startsWith("−")).toBe(true);
      expect(presentation.lines[0]?.amount).toBe(presentation.total);
      expect(file.fileName).toBe(`${document.documentNumber}.pdf`);
      expect(Buffer.from(file.bytes.subarray(0, 5)).toString()).toBe("%PDF-");
      expect(pageCount).toBe(1);
      for (const shown of [
        document.documentNumber,
        document.correctedInvoice.invoiceNumber,
        presentation.total,
      ]) {
        expect(text).toContain(printed(shown));
      }
      if (getLocaleDefinition(document.locale).script !== "latin") return;
      for (const shown of [
        presentation.title,
        presentation.status.toLocaleUpperCase(document.locale),
        presentation.reference,
        presentation.settlement,
        ...presentation.lines.map((line) => line.description),
        ...presentation.lines.map((line) => line.amount),
        ...presentation.factColumns.flat().map((fact) => fact.value),
      ]) {
        expect(text).toContain(printed(shown));
      }
    }
  );

  test("reverses only the uncredited balance after multiple prior partial credits for both paid and unpaid invoices", async () => {
    const invoice = makeTestManualInvoiceDocument("en-US", "1000.00");
    const prior1 = formatCorrectiveDocumentNumber({ year: 2026, sequence: 31 });
    const prior2 = formatCorrectiveDocumentNumber({ year: 2026, sequence: 32 });
    const priorPartialCredits = [
      { documentNumber: prior1, creditedAmount: "300.25" },
      { documentNumber: prior2, creditedAmount: "149.75" },
    ] as const;

    const unpaidRemaining = correct(invoice, "invoice_cancellation", 33, {
      priorPartialCredits,
    });
    const paidRemaining = correct(invoice, "invoice_cancellation", 34, {
      recordedPayment: { paidOn: plainDateStringSchema.make("2026-09-10") },
      priorPartialCredits,
    });
    const plainCancel = correct(invoice, "invoice_cancellation", 35);

    expect(unpaidRemaining.documentKind).toBe("invoice-cancellation");
    expect(unpaidRemaining.settlement).toBe("nothing_due");
    expect(unpaidRemaining.total).toBe("-550");
    expect(unpaidRemaining.lines).toHaveLength(1);
    expect(unpaidRemaining.lines[0]?.amount).toBe("-550");
    expect(unpaidRemaining.priorCorrectiveDocumentNumbers).toEqual([
      prior1,
      prior2,
    ]);

    expect(paidRemaining.documentKind).toBe("invoice-cancellation");
    expect(paidRemaining.settlement).toBe("refund_due");
    expect(paidRemaining.total).toBe("-550");
    expect(paidRemaining.lines).toHaveLength(1);
    expect(paidRemaining.lines[0]?.amount).toBe("-550");
    expect(paidRemaining.priorCorrectiveDocumentNumbers).toEqual([
      prior1,
      prior2,
    ]);

    const plainPresentation = getCorrectiveDocumentPresentation(plainCancel);
    for (const doc of [unpaidRemaining, paidRemaining]) {
      const presentation = getCorrectiveDocumentPresentation(doc);
      expect(presentation.reference).not.toBe(plainPresentation.reference);
      expect(presentation.reference).toContain(prior1);
      expect(presentation.reference).toContain(prior2);

      const { bytes } = await render(doc);
      const { pageCount, text } = await extractPdfText(bytes);
      expect(pageCount).toBe(1);
      expect(text).toContain(doc.documentNumber);
      expect(text).toContain(prior1);
      expect(text).toContain(prior2);
      expect(text).toContain(printed(presentation.total));
      expect(text).not.toContain(printed(plainPresentation.total));
      expect(text).toContain(printed(presentation.settlement));
    }
  });

  test("distinguishes partial-credit presentation, causes, VAT note, and distinct event date from full cancellation", async () => {
    const invoice = makeCoworkInvoiceDocument("cs-CZ");
    const fullCancel = correct(invoice, "invoice_cancellation", 41);
    const adminPartial = correct(invoice, "partial_credit", 42, {
      partialCreditAmount: "100.00",
    });
    const withdrawalSameDay = correct(invoice, "customer_withdrawal", 43, {
      actor: { source: "customer-withdrawal" },
      eventAt: Temporal.Instant.from("2026-11-15T06:00:00Z"),
      partialCreditAmount: "100.00",
    });
    const withdrawalEarlierDay = correct(invoice, "customer_withdrawal", 44, {
      actor: { source: "customer-withdrawal" },
      eventAt: Temporal.Instant.from("2026-11-12T12:00:00Z"),
      partialCreditAmount: "100.00",
    });

    const fullPresentation = getCorrectiveDocumentPresentation(fullCancel);
    const adminPresentation = getCorrectiveDocumentPresentation(adminPartial);
    const sameDayPresentation =
      getCorrectiveDocumentPresentation(withdrawalSameDay);
    const earlierDayPresentation =
      getCorrectiveDocumentPresentation(withdrawalEarlierDay);

    expect(adminPresentation.status).not.toBe(fullPresentation.status);
    expect(adminPresentation.reference).not.toBe(fullPresentation.reference);
    expect(adminPresentation.settlement).not.toBe(fullPresentation.settlement);
    expect(sameDayPresentation.lines[0]?.description).not.toBe(
      adminPresentation.lines[0]?.description
    );
    expect(sameDayPresentation.factColumns[1].at(-1)?.value).not.toBe(
      adminPresentation.factColumns[1].at(-1)?.value
    );

    expect(sameDayPresentation.factColumns[1]).toHaveLength(2);
    expect(earlierDayPresentation.factColumns[1]).toHaveLength(3);
    const eventDateFact = earlierDayPresentation.factColumns[1][1];
    expect(eventDateFact).toBeDefined();

    const { bytes } = await render(withdrawalEarlierDay);
    const parsed = await extractPdfText(bytes);
    expect(parsed.pageCount).toBe(1);
    expect(parsed.text).toContain(eventDateFact?.value ?? "");
    expect(parsed.text).toContain(printed(earlierDayPresentation.total));

    const vatPayerPartial = correct(
      { ...invoice, supplier: { ...invoice.supplier, vatStatus: "vat-payer" } },
      "partial_credit",
      45,
      { partialCreditAmount: "100.00" }
    );
    expect(adminPresentation.vatStatement).toBeDefined();
    expect(
      getCorrectiveDocumentPresentation(vatPayerPartial).vatStatement
    ).toBeUndefined();
    const vatPayerText = (
      await extractPdfText((await render(vatPayerPartial)).bytes)
    ).text;
    expect(vatPayerText).not.toContain(adminPresentation.vatStatement ?? "");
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

  test("prints a Czech credit note and its settlement with Czech money", () => {
    const presentation = getCorrectiveDocumentPresentation(
      correct(
        makeTestManualInvoiceDocument("cs-CZ", "1234.50", {
          status: "paid",
          date: plainDateStringSchema.make("2026-08-20"),
        })
      )
    );
    expect(printed(presentation.total)).toBe("−1 234,50 Kč");
    expect(presentation.lines.map(({ amount }) => printed(amount))).toEqual([
      "−1 234,50 Kč",
    ]);
    expect(printed(presentation.settlement)).toContain("1 234,50 Kč");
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
      expect(text).toContain(
        printed(getCorrectiveDocumentPresentation(document).total)
      );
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

  test.each(supportedLocales)(
    "prints already-refunded date only in settlement text and year-end Prague event date in header (%s)",
    async (locale) => {
      const invoice = makeCoworkInvoiceDocument(locale, {
        businessBuyer: true,
      });
      // Issued 2027-01-01 00:30 CET (= 2026-12-31T23:30:00Z), event on 2026-12-31 Prague midnight (= 2026-12-30T23:00:00Z),
      // refunded on 2026-12-29 15:00 CET (= 2026-12-29T14:00:00Z).
      const issuedAt = Temporal.Instant.from("2026-12-31T23:30:00Z");
      const eventAt = Temporal.Instant.from("2026-12-30T23:00:00Z");
      const refundedAt = Temporal.Instant.from("2026-12-29T14:00:00Z");

      const notYetRefundedFull = correct(invoice, "invoice_cancellation", 71, {
        issuedAt,
        eventAt,
      });
      const refundedFull = correct(invoice, "invoice_cancellation", 72, {
        issuedAt,
        eventAt,
        refundedAt,
      });
      const notYetRefundedPartial = correct(invoice, "partial_credit", 73, {
        issuedAt,
        eventAt,
        partialCreditAmount: "100.00",
      });
      const refundedPartial = correct(invoice, "partial_credit", 74, {
        issuedAt,
        eventAt,
        refundedAt,
        partialCreditAmount: "100.00",
      });

      const fullPres = getCorrectiveDocumentPresentation(refundedFull);
      const pendingFullPres =
        getCorrectiveDocumentPresentation(notYetRefundedFull);
      const partialPres = getCorrectiveDocumentPresentation(refundedPartial);
      const pendingPartialPres = getCorrectiveDocumentPresentation(
        notYetRefundedPartial
      );

      // Header has issue date, event date (Dec 31 != Jan 1 in Prague), and cause — NEVER refund date
      expect(fullPres.factColumns[1]).toHaveLength(3);
      expect(partialPres.factColumns[1]).toHaveLength(3);
      expect(fullPres.factColumns[1]).toEqual(pendingFullPres.factColumns[1]);
      expect(fullPres.settlement).not.toBe(pendingFullPres.settlement);
      expect(partialPres.settlement).not.toBe(pendingPartialPres.settlement);

      // Same Prague calendar date (2027-01-01) omits the event date header row
      const sameDayEvent = correct(invoice, "invoice_cancellation", 75, {
        issuedAt,
        eventAt: Temporal.Instant.from("2026-12-31T23:00:00Z"),
        refundedAt,
      });
      expect(
        getCorrectiveDocumentPresentation(sameDayEvent).factColumns[1]
      ).toHaveLength(2);

      for (const [doc, pres] of [
        [refundedFull, fullPres],
        [refundedPartial, partialPres],
      ] as const) {
        const { bytes } = await render(doc);
        const { pageCount, text } = await extractPdfText(bytes);
        expect(pageCount).toBe(1);
        if (getLocaleDefinition(locale).script === "latin") {
          expect(text).toContain(printed(pres.settlement));
          expect(text).toContain(pres.factColumns[1][0]?.value ?? "");
          expect(text).toContain(pres.factColumns[1][1]?.value ?? "");
        }
      }
    }
  );
});
