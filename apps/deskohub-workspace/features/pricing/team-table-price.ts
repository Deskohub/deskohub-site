import type { PublicOfferingAdvertisedPrice } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { type Locale, m } from "@/features/i18n";
import { formatMoney, type Money, moneyWithValue } from "@/shared/money/money";
import { getOfferingSale } from "./offering-sale";

export type TeamTablePrice = {
  readonly seats: number;
  readonly base: Money;
  readonly hourly: Money;
  readonly advertisedPrice?: PublicOfferingAdvertisedPrice;
};

/** What a one-hour booking of this table costs before any sale. */
export const getTeamTableFirstHourAmount = (price: TeamTablePrice): Money =>
  moneyWithValue(price.base.value + price.hourly.value, price.base);

export const getTeamTablePriceCopy = (
  price: TeamTablePrice,
  locale: Locale
) => {
  const sale = getOfferingSale(price, locale);
  const firstHourAmount = formatMoney(
    getTeamTableFirstHourAmount(price),
    locale
  );
  return {
    title: m.reservationTableSizeOption({ seats: price.seats }, { locale }),
    firstHour: m.reservationTableFirstHourPrice(
      { price: firstHourAmount },
      { locale }
    ),
    firstHourAmount,
    firstHourLabel: m.reservationTableFirstHourLabel({}, { locale }),
    followingHour: m.reservationTableFollowingHourPrice(
      { price: formatMoney(price.hourly, locale) },
      { locale }
    ),
    sale: sale && m.pricingTeamTableSale(sale, { locale }),
  };
};

/** The tile copy as one sentence, for Markdown and structured data. */
export const getTeamTablePriceSummary = (
  price: TeamTablePrice,
  locale: Locale
) => {
  const { title, firstHour, followingHour } = getTeamTablePriceCopy(
    price,
    locale
  );
  return `${title} · ${firstHour} ${followingHour}`;
};
