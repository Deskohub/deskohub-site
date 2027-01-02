import type { PublicPriceListOffering } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { tableMinimumSeats } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { Match } from "effect";
import { getTableBaseAmount } from "@/features/checkout/table-product-catalog";
import { type Locale, m } from "@/features/i18n";
import { formatMoney, type Money } from "@/shared/money/money";
import { getOfferingSale } from "./offering-sale";
import type { TeamTablePrice } from "./team-table-price";

/** The least a product costs, and a sale that makes it cheaper today. */
export type StartingPrice = {
  readonly price: string;
  readonly sale?: string;
};

const getSmallestBookingPrice = (offering: PublicPriceListOffering): Money =>
  offering.kind === "office" ? offering.startingPrice : offering.price;

const getAdvertisedPrice = (offering: PublicPriceListOffering): Money =>
  offering.advertisedPrice?.price ?? getSmallestBookingPrice(offering);

const findCheapest = (
  offerings: ReadonlyArray<PublicPriceListOffering>,
  getPrice: (offering: PublicPriceListOffering) => Money
) =>
  offerings.reduce<PublicPriceListOffering | undefined>(
    (cheapest, offering) =>
      cheapest && getPrice(cheapest).value <= getPrice(offering).value
        ? cheapest
        : offering,
    undefined
  );

/** The regular price of the offering's smallest booking, and what it buys. */
export const getOfferingStartingPriceCopy = (
  offering: PublicPriceListOffering,
  locale: Locale
): string => {
  const price = formatMoney(getSmallestBookingPrice(offering), locale);
  const perDay = m.pricingPerDay({ price }, { locale });

  return Match.value(offering).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: () => m.pricingFrom({ price: perDay }, { locale }),
      "meeting-room": ({ durationLabel }) =>
        m.pricingFromScoped({ price, scope: durationLabel }, { locale }),
      office: () =>
        m.pricingFromScoped(
          {
            price: perDay,
            scope: m.reservationOfficeSeatCountOption({ count: 1 }, { locale }),
          },
          { locale }
        ),
    })
  );
};

/**
 * The starting price of one product family, or nothing when the price list
 * has no price for it. During a sale the line names the cheapest discounted
 * booking, which may be another offering than the cheapest regular one.
 */
export const getFamilyStartingPrice = (
  offerings: ReadonlyArray<PublicPriceListOffering>,
  kind: PublicPriceListOffering["kind"],
  locale: Locale
): StartingPrice | undefined => {
  const priced = offerings.filter(
    (offering) =>
      offering.kind === kind && getSmallestBookingPrice(offering).value > 0
  );
  const cheapest = findCheapest(priced, getSmallestBookingPrice);
  const cheapestToday = findCheapest(priced, getAdvertisedPrice);
  if (!(cheapest && cheapestToday)) return undefined;

  const sale = getOfferingSale(cheapestToday, locale);
  const saleMessage =
    kind === "office" ? m.pricingOfficeSalePrice : m.pricingSalePrice;
  return {
    price: getOfferingStartingPriceCopy(cheapest, locale),
    ...(sale && { sale: saleMessage(sale, { locale }) }),
  };
};

/**
 * The Team Table's starting price: a booking for the smallest group. Nothing
 * while the price list has no table to book.
 */
export const getTeamTableStartingPrice = (
  prices: ReadonlyArray<TeamTablePrice>,
  locale: Locale
): StartingPrice | undefined =>
  prices.length > 0
    ? {
        price: m.pricingFromScoped(
          {
            price: m.reservationTableBookingPrice(
              {
                price: formatMoney(
                  getTableBaseAmount(tableMinimumSeats),
                  locale
                ),
              },
              { locale }
            ),
            scope: m.reservationTableSizeOption(
              { seats: tableMinimumSeats },
              { locale }
            ),
          },
          { locale }
        ),
      }
    : undefined;

/** The lines a starting price shows, for Markdown. */
export const getStartingPriceLines = (
  startingPrice: StartingPrice | undefined
): ReadonlyArray<string> =>
  startingPrice
    ? [startingPrice.price, ...(startingPrice.sale ? [startingPrice.sale] : [])]
    : [];
