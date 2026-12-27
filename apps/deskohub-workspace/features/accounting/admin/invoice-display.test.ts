import { expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { m } from "@/features/administration/i18n";
import {
  getInvoiceChannelLabel,
  getInvoiceCustomerErrorMessage,
  getInvoiceCustomerName,
  getInvoiceSourceLabel,
} from "./invoice-display";

test("labels the invoice provenance in the route locale", () => {
  expect(getInvoiceChannelLabel("dhw-cli", "cs-CZ")).toBe("CLI dhw");
  expect(getInvoiceChannelLabel("legacy", "en-US")).toBe("Legacy / unknown");
});

test("names a pass purchase by its product in every locale", () => {
  for (const locale of supportedLocales) {
    const label = (passProduct: "entry-pack" | "unlimited" | null) =>
      getInvoiceSourceLabel({ source: "pass-purchase", passProduct }, locale);
    expect(label("entry-pack")).toBe(
      m.accountingInvoiceSourceEntryPack({}, { locale })
    );
    expect(label("unlimited")).toBe(
      m.accountingInvoiceSourceUnlimited({}, { locale })
    );
    // A backend released before the website sends no product.
    expect(label(null)).toBe(
      m.accountingInvoiceSourcePassPurchase({}, { locale })
    );
    expect(
      new Set([label("entry-pack"), label("unlimited"), label(null)]).size
    ).toBe(3);
  }
});

test("explains a rejected customer in the route locale", () => {
  expect(
    getInvoiceCustomerErrorMessage("customer-email-ambiguous", "cs-CZ")
  ).toBe(m.accountingInvoiceCustomerEmailAmbiguous({}, { locale: "cs-CZ" }));
  expect(
    getInvoiceCustomerErrorMessage("customer-email-ambiguous", "cs-CZ")
  ).not.toBe(
    getInvoiceCustomerErrorMessage("customer-email-ambiguous", "en-US")
  );
});

test("explains a deleted or expired customer as inactive", () => {
  for (const locale of supportedLocales)
    expect(getInvoiceCustomerErrorMessage("customer-deleted", locale)).toBe(
      m.accountingInvoiceCustomerInactive({}, { locale })
    );
});

test("names an unnamed customer in the route locale", () => {
  const unnamed = { displayName: "Unnamed customer", hasName: false };
  expect(getInvoiceCustomerName(unnamed, "cs-CZ")).toBe("Zákazník bez jména");
  expect(getInvoiceCustomerName(unnamed, "en-US")).toBe("Unnamed customer");
  expect(
    getInvoiceCustomerName(
      { displayName: "Ada Lovelace", hasName: true },
      "cs-CZ"
    )
  ).toBe("Ada Lovelace");
});
