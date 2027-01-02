import {
  advertisedPriceRequestEquals,
  type PreloadedAdvertisedPrice,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { getPublicOfferingAdvertisedPrice } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { getTableOfferAdvertisedPriceRequest } from "@deskohub/workspace-domain/features/reservation/table-advertised-price";
import { getTableBaseAmount } from "@/features/checkout/table-product-catalog";
import type { Locale } from "@/features/i18n";
import type { TeamTablePrice } from "./team-table-price";

type OfferContext = { readonly date: string; readonly locale: Locale };

/** The public price request of each table size's smallest booking. */
export const getTeamTableOfferPriceRequests = (
  sizes: ReadonlyArray<number>,
  context: OfferContext
) =>
  sizes.flatMap(
    (seats) => getTableOfferAdvertisedPriceRequest({ ...context, seats }) ?? []
  );

/** Each size's regular price, with today's public price when it preloaded. */
export const getTeamTableOfferPrices = (
  sizes: ReadonlyArray<number>,
  preloaded: ReadonlyArray<PreloadedAdvertisedPrice>,
  context: OfferContext
): ReadonlyArray<TeamTablePrice> =>
  sizes.map((seats) => {
    const request = getTableOfferAdvertisedPriceRequest({ ...context, seats });
    const payment =
      request &&
      preloaded.find((candidate) =>
        advertisedPriceRequestEquals(candidate.request, request)
      )?.advertisedPrice.quote.payment;
    return {
      seats,
      base: getTableBaseAmount(seats),
      ...(payment && {
        advertisedPrice: getPublicOfferingAdvertisedPrice(payment),
      }),
    };
  });
