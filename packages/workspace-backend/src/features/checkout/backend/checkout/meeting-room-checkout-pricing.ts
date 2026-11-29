import { getMeetingRoomCheckoutSummary } from "@deskohub/workspace-domain/features/checkout/checkout-summary-meeting-room";
import type { ReservationQuoteError } from "@deskohub/workspace-domain/features/checkout/reservation-quote-error";
import { getReservationQuoteFingerprint } from "@deskohub/workspace-domain/features/checkout/reservation-quote-fingerprint";
import {
  getMeetingRoomReservationQuote,
  type MeetingRoomReservationQuote,
} from "@deskohub/workspace-domain/features/checkout/reservation-quote-meeting-room";
import type { DiscountQuote } from "@deskohub/workspace-domain/features/discounts/contracts";
import {
  getMeetingRoomAdvertisedPriceReservation,
  type MeetingRoomAdvertisedPriceReservation,
  type MeetingRoomReservationDetails,
  type MeetingRoomReservationPricingInput,
  meetingRoomAdvertisedPriceReservationEquals,
} from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-pricing";
import { getMeetingRoomLastServiceDate } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-time";
import type { normalizedMeetingRoomReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { Effect } from "effect";
import type {
  DiscountAffirmationUnavailableError,
  DiscountResolutionError,
} from "../../../discounts/errors";
import {
  type ReservationAdvertisementAffirmation,
  type ReservationAdvertisementAffirmationInput,
  type ReservationAdvertisementQuote,
  type ReservationAdvertisementQuoteInput,
  type ReservationCustomerQuoteInput,
  type ReservationDiscountCodeClearInput,
  type ReservationDiscountCodeClearResult,
  type ReservationDiscountCodePriceInput,
  type ReservationDiscountCodeVerdict,
  type ReservationPaymentPriceAffirmation,
  type ReservationPaymentPriceAffirmationInput,
  type ReservationPaymentRepricingInput,
  type ReservationPreparedCustomerQuote,
  reservationCheckoutPricing,
} from "./reservation-checkout-pricing";

type NormalizedMeetingRoomReservationOrder =
  typeof normalizedMeetingRoomReservationOrderSchema.Type;

export type MeetingRoomCheckoutPricingError =
  | ReservationQuoteError
  | DiscountResolutionError
  | DiscountAffirmationUnavailableError;

export type MeetingRoomAdvertisementQuoteInput =
  ReservationAdvertisementQuoteInput<MeetingRoomAdvertisedPriceReservation>;

export type MeetingRoomAdvertisementAffirmationInput =
  ReservationAdvertisementAffirmationInput<
    MeetingRoomAdvertisedPriceReservation,
    NormalizedMeetingRoomReservationOrder,
    MeetingRoomReservationQuote
  >;

export type MeetingRoomCustomerQuoteInput = ReservationCustomerQuoteInput<
  NormalizedMeetingRoomReservationOrder,
  MeetingRoomReservationQuote
>;

export type MeetingRoomPaymentPriceAffirmationInput =
  ReservationPaymentPriceAffirmationInput<
    NormalizedMeetingRoomReservationOrder,
    MeetingRoomReservationQuote
  >;

export type MeetingRoomPaymentRepricingInput = ReservationPaymentRepricingInput<
  NormalizedMeetingRoomReservationOrder,
  MeetingRoomReservationQuote
>;

export type MeetingRoomDiscountCodePriceInput =
  ReservationDiscountCodePriceInput<
    NormalizedMeetingRoomReservationOrder,
    MeetingRoomReservationQuote
  >;

export type MeetingRoomDiscountCodeClearInput =
  ReservationDiscountCodeClearInput<
    NormalizedMeetingRoomReservationOrder,
    MeetingRoomReservationQuote
  >;

export type MeetingRoomDiscountCodeClearResult =
  ReservationDiscountCodeClearResult<
    NormalizedMeetingRoomReservationOrder,
    MeetingRoomReservationQuote
  >;

export type MeetingRoomAdvertisementQuote = ReservationAdvertisementQuote<
  MeetingRoomAdvertisedPriceReservation,
  MeetingRoomReservationQuote
>;

export type MeetingRoomAdvertisementAffirmation =
  ReservationAdvertisementAffirmation<
    NormalizedMeetingRoomReservationOrder,
    MeetingRoomReservationQuote
  >;

export type MeetingRoomCustomerQuote = ReservationPreparedCustomerQuote<
  NormalizedMeetingRoomReservationOrder,
  MeetingRoomReservationQuote
>;

export type MeetingRoomPaymentPriceAffirmation =
  ReservationPaymentPriceAffirmation<
    NormalizedMeetingRoomReservationOrder,
    MeetingRoomReservationQuote
  >;

export type MeetingRoomDiscountCodeVerdict = ReservationDiscountCodeVerdict<
  NormalizedMeetingRoomReservationOrder,
  MeetingRoomReservationQuote
>;

const getMeetingRoomPricingContext = Effect.fn(
  "MeetingRoomCheckoutPricing.getPricingContext"
)(function* (reservation: MeetingRoomPricingSelection) {
  const undiscountedQuote = yield* getMeetingRoomReservationQuote(reservation);
  const [productItem] = undiscountedQuote.items;

  return {
    reservation,
    discountInput: {
      product: {
        kind: "meeting-room" as const,
        duration: productItem.duration,
      },
      discountableSubtotal: productItem.amount,
      firstServiceDate: reservation.reservationDate,
      lastServiceDate:
        getMeetingRoomPricingSelectionLastServiceDate(reservation),
    },
  };
});

/**
 * PII-free meeting-room selection that pricing accepts: advertised-price
 * inputs or the reservation domain's details projection. A full order
 * satisfies it structurally through `MeetingRoomReservationDetails`.
 */
type MeetingRoomPricingSelection =
  | MeetingRoomReservationPricingInput
  | MeetingRoomReservationDetails;

/**
 * Hourly bookings can cross midnight, so concrete reservations derive the
 * last service date from their exclusive end instead of the start date.
 */
const getMeetingRoomPricingSelectionLastServiceDate = (
  selection: MeetingRoomPricingSelection
) =>
  "endsAt" in selection
    ? getMeetingRoomLastServiceDate(selection)
    : selection.lastServiceDate;

type MeetingRoomPricingContext = Effect.Success<
  ReturnType<typeof getMeetingRoomPricingContext>
>;

const buildMeetingRoomQuote = Effect.fn(
  "MeetingRoomCheckoutPricing.buildQuote"
)(function* (input: {
  readonly pricing: MeetingRoomPricingContext;
  readonly discountQuote: DiscountQuote;
}) {
  const quoteWithoutFingerprint = yield* getMeetingRoomReservationQuote(
    input.pricing.reservation,
    { discountQuote: input.discountQuote }
  );

  return {
    ...quoteWithoutFingerprint,
    fingerprint: getReservationQuoteFingerprint(
      input.pricing.reservation,
      quoteWithoutFingerprint
    ),
  };
});

export const meetingRoomCheckoutPricing = reservationCheckoutPricing<
  MeetingRoomPricingSelection,
  MeetingRoomAdvertisedPriceReservation,
  NormalizedMeetingRoomReservationOrder,
  MeetingRoomPricingContext,
  MeetingRoomReservationQuote,
  ReservationQuoteError,
  ReservationQuoteError
>({
  advertised: {
    project: getMeetingRoomAdvertisedPriceReservation,
    equals: meetingRoomAdvertisedPriceReservationEquals,
  },
  getPricingContext: getMeetingRoomPricingContext,
  buildQuote: buildMeetingRoomQuote,
  getCheckoutSummary: ({ quote }) => getMeetingRoomCheckoutSummary(quote),
});
