import { Effect } from "effect";
import type { DiscountQuote } from "../discounts/contracts";
import {
  getOfficeReservationDayCount,
  type OfficeReservationPricingInput,
} from "../reservation/office-reservation-pricing";
import {
  getWorkspaceOfficeAccessPrice,
  getWorkspaceOfficePrice,
  getWorkspaceOfficeSeatPrice,
} from "./product-catalog";
import { getReservationQuoteFingerprint } from "./reservation-quote-fingerprint";

export {
  getOfficeSeatsAmount,
  type OfficeReservationQuote,
  officeReservationQuoteItemSchema,
  officeReservationQuoteSchema,
} from "./reservation-quote-schema";

export type CanonicalOfficeReservation = {
  readonly kind: "office";
  readonly startsOn: OfficeReservationPricingInput["startsOn"];
  readonly endsOn: OfficeReservationPricingInput["endsOn"];
  readonly seats: OfficeReservationPricingInput["seats"];
};

export const getOfficeReservationQuote = (
  reservation: OfficeReservationPricingInput,
  options: { readonly discountQuote?: DiscountQuote } = {}
) => {
  const dayCount = getOfficeReservationDayCount(reservation);
  const amount = getWorkspaceOfficePrice({
    seats: reservation.seats,
    dayCount,
  });
  const accessAmount = getWorkspaceOfficeAccessPrice(dayCount);
  const seatAmount = getWorkspaceOfficeSeatPrice(dayCount);
  const discounts = options.discountQuote?.discounts ?? [];
  const expectedPrice = options.discountQuote?.discountedSubtotal ?? amount;

  return Effect.succeed({
    items: [
      {
        type: "office" as const,
        dayCount,
        seats: reservation.seats,
        accessAmount,
        seatAmount,
        amount,
      },
    ] as const,
    payment: {
      expectedPrice,
      undiscountedPrice: amount,
      discounts,
    },
  });
};

export const buildOfficeReservationQuote = Effect.fn(
  "buildOfficeReservationQuote"
)(function* (
  reservation: OfficeReservationPricingInput,
  options: { readonly discountQuote?: DiscountQuote } = {}
) {
  const quoteWithoutFingerprint = yield* getOfficeReservationQuote(
    reservation,
    options
  );

  return {
    ...quoteWithoutFingerprint,
    fingerprint: getReservationQuoteFingerprint(
      reservation,
      quoteWithoutFingerprint
    ),
  };
});

export const getCanonicalOfficeReservation = (
  reservation: OfficeReservationPricingInput
): CanonicalOfficeReservation => ({
  kind: "office",
  startsOn: reservation.startsOn,
  endsOn: reservation.endsOn,
  seats: reservation.seats,
});
