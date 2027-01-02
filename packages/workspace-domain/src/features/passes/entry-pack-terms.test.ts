import { expect, test } from "bun:test";
import { formatMoney } from "../../shared/money/money";
import { entryPackCoffeePrice } from "./entry-pack-discovery";
import { entryPackTerms } from "./entry-pack-terms";
import { entryPackOffers } from "./pass-offer";

test("the English terms carry each pack's validity and the coffee price, without markup", () => {
  for (const { product, validityMonths } of entryPackOffers) {
    expect(entryPackTerms).toContain(
      `${product.size} entries for ${validityMonths} months`
    );
  }
  expect(entryPackTerms).toContain(formatMoney(entryPackCoffeePrice, "en-US"));
  expect(entryPackTerms).not.toMatch(/[<>{}]/);
});
