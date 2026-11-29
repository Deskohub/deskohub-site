import { getOfficeCheckoutSummary } from "@deskohub/workspace-domain/features/checkout/checkout-summary-office";
import {
  buildOfficeReservationQuote,
  getOfficeReservationQuote,
  type OfficeReservationQuote,
} from "@deskohub/workspace-domain/features/checkout/reservation-quote-office";
import type { DiscountQuote } from "@deskohub/workspace-domain/features/discounts/contracts";
import type { normalizedOfficeReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import {
  getOfficeAdvertisedPriceReservation,
  getOfficeReservationProductIdentity,
  type OfficeAdvertisedPriceReservation,
  type OfficeReservationPricingInput,
  officeAdvertisedPriceReservationEquals,
} from "@deskohub/workspace-domain/features/reservation/office-reservation-pricing";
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

type NormalizedOfficeReservationOrder =
  typeof normalizedOfficeReservationOrderSchema.Type;

export type OfficeCheckoutPricingError =
  | DiscountResolutionError
  | DiscountAffirmationUnavailableError;
export type OfficeAdvertisementQuoteInput =
  ReservationAdvertisementQuoteInput<OfficeAdvertisedPriceReservation>;
export type OfficeAdvertisementAffirmationInput =
  ReservationAdvertisementAffirmationInput<
    OfficeAdvertisedPriceReservation,
    NormalizedOfficeReservationOrder,
    OfficeReservationQuote
  >;
export type OfficeCustomerQuoteInput = ReservationCustomerQuoteInput<
  NormalizedOfficeReservationOrder,
  OfficeReservationQuote
>;
export type OfficePaymentPriceAffirmationInput =
  ReservationPaymentPriceAffirmationInput<
    NormalizedOfficeReservationOrder,
    OfficeReservationQuote
  >;

export type OfficePaymentRepricingInput = ReservationPaymentRepricingInput<
  NormalizedOfficeReservationOrder,
  OfficeReservationQuote
>;
export type OfficeDiscountCodePriceInput = ReservationDiscountCodePriceInput<
  NormalizedOfficeReservationOrder,
  OfficeReservationQuote
>;

export type OfficeDiscountCodeClearInput = ReservationDiscountCodeClearInput<
  NormalizedOfficeReservationOrder,
  OfficeReservationQuote
>;

export type OfficeDiscountCodeClearResult = ReservationDiscountCodeClearResult<
  NormalizedOfficeReservationOrder,
  OfficeReservationQuote
>;
export type OfficeAdvertisementQuote = ReservationAdvertisementQuote<
  OfficeAdvertisedPriceReservation,
  OfficeReservationQuote
>;
export type OfficeAdvertisementAffirmation =
  ReservationAdvertisementAffirmation<
    NormalizedOfficeReservationOrder,
    OfficeReservationQuote
  >;
export type OfficeCustomerQuote = ReservationPreparedCustomerQuote<
  NormalizedOfficeReservationOrder,
  OfficeReservationQuote
>;
export type OfficePaymentPriceAffirmation = ReservationPaymentPriceAffirmation<
  NormalizedOfficeReservationOrder,
  OfficeReservationQuote
>;
export type OfficeDiscountCodeVerdict = ReservationDiscountCodeVerdict<
  NormalizedOfficeReservationOrder,
  OfficeReservationQuote
>;

const getOfficePricingContext = Effect.fn(
  "OfficeCheckoutPricing.getPricingContext"
)(function* (reservation: OfficeReservationPricingInput) {
  const undiscountedQuote = yield* getOfficeReservationQuote(reservation);
  const [productItem] = undiscountedQuote.items;

  return {
    reservation,
    discountInput: {
      product: getOfficeReservationProductIdentity(reservation),
      discountableSubtotal: productItem.amount,
      firstServiceDate: reservation.startsOn,
      lastServiceDate: reservation.endsOn,
    },
  };
});

type OfficePricingContext = Effect.Success<
  ReturnType<typeof getOfficePricingContext>
>;

const buildOfficeQuote = Effect.fn("OfficeCheckoutPricing.buildQuote")(
  (input: {
    readonly pricing: OfficePricingContext;
    readonly discountQuote: DiscountQuote;
  }) =>
    buildOfficeReservationQuote(input.pricing.reservation, {
      discountQuote: input.discountQuote,
    })
);

export const officeCheckoutPricing = reservationCheckoutPricing<
  OfficeReservationPricingInput,
  OfficeAdvertisedPriceReservation,
  NormalizedOfficeReservationOrder,
  OfficePricingContext,
  OfficeReservationQuote,
  never,
  never
>({
  advertised: {
    project: getOfficeAdvertisedPriceReservation,
    equals: officeAdvertisedPriceReservationEquals,
  },
  getPricingContext: getOfficePricingContext,
  buildQuote: buildOfficeQuote,
  getCheckoutSummary: ({ quote }) => getOfficeCheckoutSummary(quote),
});
