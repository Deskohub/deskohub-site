import { Effect } from "effect";
import {
  getWorkspaceOfficeAccessPrice,
  getWorkspaceOfficePrice,
  getWorkspaceOfficeSeatPrice,
} from "@/features/checkout/product-catalog";
import { getReservationQuoteFingerprint } from "@/features/checkout/reservation-quote-fingerprint";
import type { DiscountQuote } from "@/features/discounts/contracts";
import {
  getOfficeReservationDayCount,
  type OfficeReservationPricingInput,
} from "@/features/reservation/office-reservation";
import { moneyWithValue } from "@/shared/money/money";

export {
  type OfficeReservationQuote,
  officeReservationQuoteItemSchema,
  officeReservationQuoteSchema,
} from "@deskohub/workspace-domain/features/checkout/reservation-quote-schema";

import type { OfficeReservationQuote } from "@deskohub/workspace-domain/features/checkout/reservation-quote-schema";

/** Every booked seat's price for the days booked: one seat's price per seat. */
export const getOfficeSeatsAmount = ({
  seatAmount,
  seats,
}: Pick<OfficeReservationQuote["items"][0], "seatAmount" | "seats">) =>
  moneyWithValue(seatAmount.value * seats, seatAmount);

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
