import { describe, expect, test } from "bun:test";
import { getPublicCatalogOfferings } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { getOfficeReservationQuote } from "@deskohub/workspace-domain/features/checkout/reservation-quote-office";
import { Effect } from "effect";
import { locales, m } from "@/features/i18n";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import {
  getFamilyStartingPrice,
  getTeamTableStartingPrice,
} from "./starting-price";

const locale = "en-US";
const price = (value: number) => formatMoney(currencyCZK(value), locale);
const offerings = getPublicCatalogOfferings({ locale, office: {} });

describe("getFamilyStartingPrice", () => {
  test.each(["cowork", "meeting-room", "office"] as const)(
    "has no %s price while the price list doesn't offer it",
    (kind) => {
      const others = offerings.filter((offering) => offering.kind !== kind);

      expect(getFamilyStartingPrice([], kind, locale)).toBeUndefined();
      expect(getFamilyStartingPrice(others, kind, locale)).toBeUndefined();
    }
  );

  test("never shows a zero price", () => {
    const free = offerings.map((offering) => ({
      ...offering,
      price: currencyCZK(0),
    }));

    expect(getFamilyStartingPrice(free, "cowork", locale)).toBeUndefined();
  });

  test("names the cheapest offering of the family, whatever the order", () => {
    const expected = getFamilyStartingPrice(offerings, "cowork", locale);

    expect(expected?.price).toContain(price(29_000));
    expect(expected).not.toHaveProperty("sale");
    expect(
      getFamilyStartingPrice(offerings.toReversed(), "cowork", locale)
    ).toEqual(expected);
  });

  test("shows today's cheapest sale beside the regular price", () => {
    const onSale = offerings.map((offering) =>
      offering.kind === "cowork" && offering.tier === "reserved-desk"
        ? {
            ...offering,
            advertisedPrice: {
              price: currencyCZK(20_500),
              discount: currencyCZK(20_500),
            },
          }
        : offering
    );

    const starting = getFamilyStartingPrice(onSale, "cowork", locale);
    expect(starting?.price).toContain(price(29_000));
    expect(starting?.sale).toBe(
      m.pricingSalePrice(
        { price: price(20_500), regularPrice: price(41_000) },
        { locale }
      )
    );
  });
});

describe("getTeamTableStartingPrice", () => {
  test("prices the smallest group only while the price list has a table", () => {
    expect(getTeamTableStartingPrice([], locale)).toBeUndefined();
    expect(
      getTeamTableStartingPrice(
        [{ seats: 6, base: currencyCZK(60_000) }],
        locale
      )?.price
    ).toContain(price(20_000));
  });
});

test.each(locales)(
  "the office starts at the least a booking costs in %s",
  (locale) => {
    const [office] = getPublicCatalogOfferings({ locale, office: {} }).filter(
      (offering) => offering.kind === "office"
    );
    if (!office) throw new Error("Expected the office offering");

    const { payment } = Effect.runSync(
      getOfficeReservationQuote({
        kind: "office",
        startsOn: "2099-08-10",
        endsOn: "2099-08-10",
        seats: 1,
      })
    );

    expect(office.startingPrice).toEqual(payment.expectedPrice);
    expect(getFamilyStartingPrice([office], "office", locale)?.price).toContain(
      formatMoney(office.startingPrice, locale)
    );
  }
);
