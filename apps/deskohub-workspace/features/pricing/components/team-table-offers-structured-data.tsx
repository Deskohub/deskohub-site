import { getWorkspacePageUrl, type Locale, m } from "@/features/i18n";
import { tableReservationPath } from "@/features/reservation/routes";
import { StructuredData } from "@/shared/components/structured-data";
import { type Money, moneyMajorAmount } from "@/shared/money/money";
import {
  getStructuredDataDocument,
  workspaceBusinessId,
} from "@/shared/utils/structured-data";
import {
  getTeamTableFirstHourAmount,
  getTeamTablePriceCopy,
  getTeamTablePriceSummary,
  type TeamTablePrice,
} from "../team-table-price";

const money = (amount: Money) => ({
  price: moneyMajorAmount(amount),
  priceCurrency: amount.currency,
});

export function TeamTableOffersStructuredData({
  locale,
  prices,
}: {
  readonly locale: Locale;
  readonly prices: ReadonlyArray<TeamTablePrice>;
}) {
  if (prices.length === 0) return null;

  return (
    <StructuredData
      data={getStructuredDataDocument({
        "@type": "Service",
        name: m.reservationTableProductTitle({}, { locale }),
        description: m.landingOfferingTeamTableText({}, { locale }),
        provider: { "@id": workspaceBusinessId },
        offers: prices.map((price) => {
          const sale = price.advertisedPrice?.discount.value
            ? price.advertisedPrice
            : undefined;
          const { firstHour, followingHour } = getTeamTablePriceCopy(
            price,
            locale
          );
          return {
            "@type": "Offer",
            url: getWorkspacePageUrl(tableReservationPath),
            description: getTeamTablePriceSummary(price, locale),
            price: sale && moneyMajorAmount(sale.price),
            priceCurrency: sale?.price.currency,
            priceValidUntil: sale?.saleLastDay,
            priceSpecification: [
              {
                "@type": "UnitPriceSpecification",
                ...money(getTeamTableFirstHourAmount(price)),
                description: firstHour,
                referenceQuantity: {
                  "@type": "QuantitativeValue",
                  value: 1,
                  unitCode: "HUR",
                },
              },
              {
                "@type": "UnitPriceSpecification",
                ...money(price.hourly),
                description: followingHour,
                unitCode: "HUR",
              },
            ],
          };
        }),
      })}
    />
  );
}
