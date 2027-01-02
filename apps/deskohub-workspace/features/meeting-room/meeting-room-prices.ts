import type { PublicPriceListOffering } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { type Locale, m } from "@/features/i18n";
import { getOfferingSale } from "@/features/pricing/offering-sale";
import { formatMoney } from "@/shared/money/money";

/** The price of each booking length, with the sale on it when one runs. */
export const getMeetingRoomPrices = (
  offerings: ReadonlyArray<PublicPriceListOffering>,
  locale: Locale
) =>
  offerings.flatMap((offering) => {
    if (offering.kind !== "meeting-room" || offering.price.value <= 0) {
      return [];
    }
    const sale = getOfferingSale(offering, locale);
    return [
      {
        duration: offering.durationLabel,
        price: formatMoney(offering.price, locale),
        ...(sale && { sale: m.pricingSalePrice(sale, { locale }) }),
      },
    ];
  });
