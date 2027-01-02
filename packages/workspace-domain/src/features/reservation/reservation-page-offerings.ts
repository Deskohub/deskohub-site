import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type {
  AdvertisedPrice,
  PreloadedAdvertisedPrice,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import {
  getPublicCatalogOfferings,
  getPublicOfferingAdvertisedPrice,
  type PublicOfferingAdvertisedPrice,
  type PublicPriceListOffering,
} from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { getReservationQuoteDiscountLastDay } from "@deskohub/workspace-domain/features/checkout/reservation-quote-schema";
import {
  type AdvertisedOptionPrice,
  getPreloadedOptionPrices,
} from "@deskohub/workspace-domain/features/reservation/advertised-option-prices";
import {
  coworkTierOptions,
  findCoworkAdvertisedPriceRequest,
  getCoworkAddOnAmount,
  getCoworkCoffeeAdvertisedPriceRequest,
  getCoworkFormAdvertisedPriceRequests,
  getCoworkTierOptionPrice,
} from "@deskohub/workspace-domain/features/reservation/cowork-advertised-price";
import {
  findMeetingRoomDurationAdvertisedPriceRequest,
  getMeetingRoomDurationAdvertisedPriceRequests,
  meetingRoomDurationOptions,
} from "@deskohub/workspace-domain/features/reservation/meeting-room-advertised-price";
import { getMeetingRoomReservationDurationKey } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-duration";
import {
  getOfficeOfferAdvertisedPriceRequest,
  officeSeatOptions,
} from "@deskohub/workspace-domain/features/reservation/office-advertised-price";
import { moneyWithValue } from "@deskohub/workspace-domain/shared/money/money";

/**
 * Structured data is public, so these offerings only ever use prices quoted
 * without a submitted code.
 */
type ReservationPageOfferingsInput = {
  /** What the page preloaded; anything missing keeps the catalog price. */
  readonly advertisedPrices: ReadonlyArray<PreloadedAdvertisedPrice>;
  readonly locale: Locale;
};

/**
 * The price an option's card advertises, with the sale it includes against
 * the option's regular amount.
 */
const getOfferingAdvertisedPrice = ({
  advertisedPrice,
  amount,
  originalAmount,
}: AdvertisedOptionPrice<AdvertisedPrice>): PublicOfferingAdvertisedPrice => {
  const discount = moneyWithValue(
    (originalAmount ?? amount).value - amount.value,
    amount
  );
  const saleLastDay =
    discount.value > 0
      ? getReservationQuoteDiscountLastDay(advertisedPrice.quote.payment)
      : undefined;

  return { price: amount, discount, ...(saleLastDay && { saleLastDay }) };
};

/** The public prices `getCoworkPageOfferings` reads. */
export const getCoworkPageOfferingPriceRequests = ({
  coffee,
  date,
  locale,
}: {
  readonly coffee: boolean;
  readonly date: string;
  readonly locale: Locale;
}) => [
  ...getCoworkFormAdvertisedPriceRequests({ coffee, date, locale }),
  getCoworkCoffeeAdvertisedPriceRequest({ date, locale, tier: "open-space" }),
];

/**
 * The cowork offerings with their public prices for the page's date and
 * coffee choice.
 */
export const getCoworkPageOfferings = ({
  advertisedPrices,
  coffee,
  date,
  locale,
}: ReservationPageOfferingsInput & {
  readonly coffee: boolean;
  readonly date: string;
}) => {
  const priceInput = { date, locale };
  const prices = getPreloadedOptionPrices(
    getCoworkFormAdvertisedPriceRequests({ ...priceInput, coffee }),
    coworkTierOptions,
    advertisedPrices
  );
  const coffeeRequest = getCoworkCoffeeAdvertisedPriceRequest({
    ...priceInput,
    tier: "open-space",
  });
  const workstationRequest = findCoworkAdvertisedPriceRequest(prices.requests, {
    entryTier: "reserved-desk",
    workstation: true,
  });
  const addOnAmounts = {
    coffee: getCoworkAddOnAmount(
      getPreloadedOptionPrices(
        [coffeeRequest],
        coworkTierOptions,
        advertisedPrices
      ).priceOf(coffeeRequest),
      "coffee"
    ),
    workstation: getCoworkAddOnAmount(
      workstationRequest && prices.priceOf(workstationRequest),
      "workstation"
    ),
  };

  return getPublicCatalogOfferings({ locale })
    .filter((offering) => offering.kind === "cowork")
    .map((offering) => {
      const tierPrice = getCoworkTierOptionPrice(prices, offering.tier);
      const tierAdvertisedPrice =
        tierPrice && getOfferingAdvertisedPrice(tierPrice);

      return {
        ...offering,
        ...(tierAdvertisedPrice && { advertisedPrice: tierAdvertisedPrice }),
        addOns: offering.addOns.map((addOn) => ({
          ...addOn,
          price: addOn.included
            ? addOn.price
            : (addOnAmounts[addOn.id] ?? addOn.price),
        })),
      } satisfies PublicPriceListOffering;
    });
};

/** The meeting-room offerings with their public prices for the page's start time. */
export const getMeetingRoomPageOfferings = ({
  advertisedPrices,
  locale,
  startDateTime,
}: ReservationPageOfferingsInput & { readonly startDateTime: string }) => {
  const prices = getPreloadedOptionPrices(
    getMeetingRoomDurationAdvertisedPriceRequests({ locale, startDateTime }),
    meetingRoomDurationOptions,
    advertisedPrices
  );

  return getPublicCatalogOfferings({ locale })
    .filter((offering) => offering.kind === "meeting-room")
    .map((offering) => {
      const request = findMeetingRoomDurationAdvertisedPriceRequest(
        prices.requests,
        getMeetingRoomReservationDurationKey(offering.duration)
      );
      const durationPrice = request && prices.of(request);
      const durationAdvertisedPrice =
        durationPrice && getOfferingAdvertisedPrice(durationPrice);

      return {
        ...offering,
        ...(durationAdvertisedPrice && {
          advertisedPrice: durationAdvertisedPrice,
        }),
      } satisfies PublicPriceListOffering;
    });
};

/**
 * The office offering at its regular breakdown, with the public price of one
 * day with one seat, as the price list shows it. The page's selection doesn't
 * change it: a discount on a larger booking says nothing about the smallest.
 */
export const getOfficePageOfferings = ({
  advertisedPrices,
  date,
  locale,
  seatCapacity,
}: ReservationPageOfferingsInput & {
  readonly date: string;
  readonly seatCapacity: number;
}) => {
  const request = getOfficeOfferAdvertisedPriceRequest({ date, locale });
  const payment = getPreloadedOptionPrices(
    [request],
    officeSeatOptions,
    advertisedPrices
  ).priceOf(request)?.quote.payment;

  return getPublicCatalogOfferings({
    locale,
    office: { maximumSeats: seatCapacity },
  })
    .filter((offering) => offering.kind === "office")
    .map(
      (offering) =>
        ({
          ...offering,
          ...(payment && {
            advertisedPrice: getPublicOfferingAdvertisedPrice(payment),
          }),
        }) satisfies PublicPriceListOffering
    );
};
