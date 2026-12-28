import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { discountIdSchema } from "@/features/discounts/contracts";
import { m } from "@/features/i18n";
import { workspaceSiteConstants } from "@/shared/utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { invoiceDocumentSchema } from "./invoice";
import {
  makeCoworkInvoiceDocument,
  makeMeetingRoomInvoiceDocument,
  makeOfficeInvoiceDocument,
  makeTestManualInvoiceDocument,
} from "./invoice.test-utils";
import { getInvoicePresentation } from "./invoice-presentation";

const normalize = (value: string) => value.replaceAll(/\s/g, " ");

describe("invoice presentation", () => {
  test("lays out identifiers beside issuance, fulfilment, and payment dates", () => {
    const presentation = getInvoicePresentation(
      makeMeetingRoomInvoiceDocument("en-US"),
      null
    );

    expect(presentation).toHaveProperty("factColumns", [
      [
        { label: "Invoice number", value: "WS-FV-2026-000002" },
        { label: "Order number", value: "reservation-2" },
      ],
      [
        { label: "Issuance date", value: "Aug 12, 2026" },
        { label: "Fulfilment date", value: "Aug 11, 2026" },
        { label: "Payment date", value: "Aug 10, 2026" },
      ],
    ]);
  });

  test.each([["cs-CZ", "Faktura", "Sdílené místo", "11. 8. 2026"]] as const)(
    "projects a %s cowork invoice",
    (locale, title, itemDescription, serviceDate) => {
      const presentation = getInvoicePresentation(
        makeCoworkInvoiceDocument(locale),
        null
      );

      expect(presentation.title).toBe(title);
      expect(presentation.status).toBe(
        locale === "cs-CZ" ? "Uhrazeno" : "Paid"
      );
      expect(presentation.factColumns.flat()).toContainEqual({
        label: locale === "cs-CZ" ? "Datum plnění" : "Fulfilment date",
        value: serviceDate,
      });
      expect(presentation.lines.map(({ description }) => description)).toEqual([
        itemDescription,
        locale === "cs-CZ" ? "Káva" : "Coffee",
      ]);
      expect(normalize(presentation.total)).toBe(
        locale === "cs-CZ" ? "340 Kč" : "CZK 340"
      );
    }
  );

  test.each([
    ["cs-CZ", "Zasedací místnost · 4 hodiny", "11. 8. 2026"],
  ] as const)(
    "projects a %s meeting-room invoice",
    (locale, description, expectedServiceDate) => {
      const presentation = getInvoicePresentation(
        makeMeetingRoomInvoiceDocument(locale),
        null
      );
      const serviceDate = presentation.factColumns
        .flat()
        .find(
          (fact) =>
            fact?.label ===
            (locale === "cs-CZ" ? "Datum plnění" : "Fulfilment date")
        )?.value;

      expect(presentation.lines[0]?.description).toBe(description);
      expect(serviceDate).toBe(expectedServiceDate);
      expect(serviceDate).not.toContain(":");
      expect(presentation.lines).toHaveLength(1);
    }
  );

  test.each([
    ["cs-CZ", "Soukromá kancelář · 2 dny · 3 místa", "11. 8. 2026"],
  ] as const)(
    "projects a %s office invoice",
    (locale, description, expectedServiceDate) => {
      const presentation = getInvoicePresentation(
        makeOfficeInvoiceDocument(locale),
        null
      );
      const serviceDate = presentation.factColumns
        .flat()
        .find(
          (fact) =>
            fact?.label ===
            (locale === "cs-CZ" ? "Datum plnění" : "Fulfilment date")
        )?.value;

      expect(presentation.lines[0]?.description).toBe(description);
      expect(serviceDate).toBe(expectedServiceDate);
    }
  );

  test("projects immutable supplier and business-buyer legal details", () => {
    const presentation = getInvoicePresentation(
      makeCoworkInvoiceDocument("cs-CZ", { businessBuyer: true }),
      null
    );

    expect(presentation.supplier).toEqual({
      heading: "Dodavatel",
      name: "Desktechub s.r.o.",
      details: [
        "Turnovská 430/10",
        "Libeň",
        "180 00 Praha 8",
        "Česko",
        "IČO: 24531596",
        "Obchodní rejstřík: C 442830, Městský soud v Praze",
        workspaceSiteConstants.contact.infoEmail,
      ],
    });
    expect(presentation.buyer).toEqual({
      heading: "Odběratel",
      name: "Žluťoučký kůň s.r.o.",
      details: [
        "Příčná 12",
        "Dům číslo 3",
        "110 00 Praha",
        "Česko",
        "IČO: 12345678",
        "DIČ: CZ12345678",
      ],
    });
    expect(presentation.vatStatement).toBe(
      m.invoiceNonVatPayerStatement({}, { locale: "cs-CZ" })
    );
  });

  test("shows immutable discounts before the final paid total", () => {
    const original = makeCoworkInvoiceDocument("en-US");
    const money = (value: number) => ({
      value,
      exponent: 2,
      currency: "CZK" as const,
    });
    const document = Schema.decodeUnknownSync(invoiceDocumentSchema)({
      ...original,
      quote: {
        ...original.quote,
        payment: {
          expectedPrice: money(22_500),
          undiscountedPrice: money(40_000),
          discounts: [
            {
              discount: {
                id: Schema.decodeUnknownSync(discountIdSchema)("summer-sale"),
                label: "Summer sale",
                adjustment: { kind: "percentage" as const, basisPoints: 5000 },
              },
              subtotalBefore: money(35_000),
              amount: money(17_500),
              subtotalAfter: money(17_500),
            },
          ],
        },
      },
    });

    const presentation = getInvoicePresentation(document, null);

    expect(presentation.lines.at(-1)).toEqual({
      kind: "discount",
      description: "Discount: Summer sale",
      amount: "−CZK 175",
    });
    expect(normalize(presentation.total)).toBe("CZK 225");
  });

  test("does not fabricate facts absent from a legacy issued invoice", () => {
    const current = makeCoworkInvoiceDocument("en-US");
    const {
      fulfilledAt: _fulfilledAt,
      paidAt: _paidAt,
      supplier,
      ...identity
    } = current;
    const { commercialRegister: _commercialRegister, ...legacySupplier } =
      supplier;
    const presentation = getInvoicePresentation(
      {
        ...identity,
        supplier: legacySupplier,
      },
      null
    );

    const factLabels = presentation.factColumns
      .flat()
      .map((fact) => fact?.label);
    expect(factLabels).not.toContain("Fulfilment date");
    expect(factLabels).not.toContain("Payment date");
    expect(presentation.supplier.details).not.toContainEqual(
      expect.stringContaining("Commercial register")
    );
  });

  test.each(["0", "-100"])(
    "prints no payment facts for a %s total manual invoice",
    (price) => {
      const nothingDue = getInvoicePresentation(
        makeTestManualInvoiceDocument("en-US", price),
        null
      );
      const requested = getInvoicePresentation(
        makeTestManualInvoiceDocument("en-US"),
        null
      );

      expect(nothingDue.factColumns[0][1]).toBeNull();
      expect(nothingDue.factColumns[1][2]).toBeNull();
      expect(requested.factColumns[0][1]).not.toBeNull();
      expect(requested.factColumns[1][2]).not.toBeNull();
      expect(nothingDue.status).not.toBe(requested.status);
      expect(nothingDue.totalLabel).not.toBe(requested.totalLabel);
    }
  );

  test("presents an already-paid manual invoice as paid", () => {
    const document = makeTestManualInvoiceDocument("en-US", "450", {
      status: "paid",
      date: "2026-08-20",
    });
    const presentation = getInvoicePresentation(document, null);

    expect(presentation.status).toBe("Paid");
    expect(presentation.totalLabel).toBe("Total paid");
    expect(presentation.factColumns.flat()).toContainEqual({
      label: "Payment date",
      value: "Aug 20, 2026",
    });
    expect(presentation.factColumns.flat()).not.toContainEqual(
      expect.objectContaining({ label: "Due date" })
    );
  });

  test("presents an invoice recorded as paid like one issued as paid", () => {
    const presentation = getInvoicePresentation(
      makeTestManualInvoiceDocument("en-US", "450"),
      { paidOn: plainDateStringSchema.make("2026-08-20") }
    );

    expect(presentation.status).toBe("Paid");
    expect(presentation.totalLabel).toBe("Total paid");
    expect(presentation.factColumns.flat()).toContainEqual({
      label: "Payment date",
      value: "Aug 20, 2026",
    });
    expect(presentation.factColumns.flat()).not.toContainEqual(
      expect.objectContaining({ label: "Due date" })
    );
  });

  test("falls back to the stored country code Intl cannot name", () => {
    const document = makeCoworkInvoiceDocument("en-US");
    const presentation = getInvoicePresentation(
      {
        ...document,
        buyer: {
          ...document.buyer,
          address: { ...document.buyer.address, country: "not-a-region" },
        },
      },
      null
    );

    expect(presentation.buyer.details).toContain("not-a-region");
    expect(presentation.supplier.details).toContain("Czechia");
  });

  describe.each(supportedLocales)("the %s VAT statement", (locale) => {
    const documents = [
      makeCoworkInvoiceDocument(locale),
      makeTestManualInvoiceDocument(locale),
    ];

    test("states that the supplier is not a VAT payer, as issued", () => {
      for (const document of documents) {
        expect(document.supplier.vatStatus).toBe("not-vat-payer");
        expect(getInvoicePresentation(document, null).vatStatement).toBe(
          m.invoiceNonVatPayerStatement({}, { locale })
        );
      }
    });

    test("states nothing on an invoice issued as a VAT payer", () => {
      for (const document of documents) {
        const presentation = getInvoicePresentation(
          {
            ...document,
            supplier: { ...document.supplier, vatStatus: "vat-payer" },
          },
          null
        );
        expect(presentation.vatStatement).toBeUndefined();
      }
    });
  });
});
