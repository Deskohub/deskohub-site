import type { PublicOfferingAdvertisedPrice } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { type Locale, m } from "@/features/i18n";
import { formatMoney, type Money } from "@/shared/money/money";
import { getOfferingSale } from "./offering-sale";

export type TeamTablePrice = {
  readonly seats: number;
  readonly base: Money;
  readonly advertisedPrice?: PublicOfferingAdvertisedPrice;
};

export const getTeamTablePriceCopy = (
  price: TeamTablePrice,
  locale: Locale
) => {
  const sale = getOfferingSale(price, locale);
  const bookingAmount = formatMoney(price.base, locale);
  return {
    title: m.reservationTableSizeOption({ seats: price.seats }, { locale }),
    booking: m.reservationTableBookingPrice(
      { price: bookingAmount },
      { locale }
    ),
    bookingAmount,
    bookingLabel: m.reservationTableBookingLabel({}, { locale }),
    sale: sale && m.pricingTeamTableSale(sale, { locale }),
  };
};

/** The tile copy as one sentence, for Markdown and structured data. */
export const getTeamTablePriceSummary = (
  price: TeamTablePrice,
  locale: Locale
) => {
  const { title, booking } = getTeamTablePriceCopy(price, locale);
  return `${title} · ${booking}`;
};
