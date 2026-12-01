import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import {
  isOfficeAdvertisedPrice,
  type OfficeAdvertisedPrice,
  type OfficeAdvertisedPriceRequest,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { getOfficeSeatsAmount } from "@deskohub/workspace-domain/features/checkout/reservation-quote-office";
import type { CanonicalPromotionCode } from "@deskohub/workspace-domain/features/discounts/contracts";
import type { AdvertisedOptionFamily } from "@deskohub/workspace-domain/features/reservation/advertised-option-prices";
import {
  getOfficeAdvertisedPriceReservation,
  getOfficeSeatOptions,
  type NormalizedOfficeReservationOrder,
} from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";

export const getOfficeAdvertisedPriceRequest = (
  reservation: Pick<
    NormalizedOfficeReservationOrder,
    "startsOn" | "endsOn" | "seats"
  > & {
    readonly locale: Locale;
    readonly submittedCode?: CanonicalPromotionCode;
  }
): OfficeAdvertisedPriceRequest => ({
  locale: reservation.locale,
  ...(reservation.submittedCode && {
    submittedCode: reservation.submittedCode,
  }),
  reservation: getOfficeAdvertisedPriceReservation(reservation),
});

export const getOfficeSeatAdvertisedPriceRequests = (
  reservation: Pick<NormalizedOfficeReservationOrder, "startsOn" | "endsOn"> & {
    readonly seatCapacity: number;
    readonly locale: Locale;
    readonly submittedCode?: CanonicalPromotionCode;
  }
) =>
  getOfficeSeatOptions(reservation.seatCapacity).map(
    (seats): OfficeAdvertisedPriceRequest =>
      getOfficeAdvertisedPriceRequest({
        ...reservation,
        seats,
      })
  );

/**
 * Each seat option shows what its seats add to the office's base price: the
 * quoted per-seat amount times its seats.
 */
export const officeSeatOptions: AdvertisedOptionFamily<
  OfficeAdvertisedPriceRequest,
  OfficeAdvertisedPrice
> = {
  isPrice: isOfficeAdvertisedPrice,
  amountOf: (price, { reservation: { details } }) => ({
    amount: getOfficeSeatsAmount({
      seatAmount: price.quote.items[0].seatAmount,
      seats: details.seats,
    }),
  }),
};

export const findOfficeSeatAdvertisedPriceRequest = (
  requests: ReadonlyArray<OfficeAdvertisedPriceRequest>,
  seats: number | undefined
) => requests.find(({ reservation: { details } }) => details.seats === seats);
