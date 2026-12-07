import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  coworkReservationDetailsSchema,
  getCoworkReservationDetails,
} from "../../reservation/cowork-reservation-pricing";
import type { NormalizedCoworkReservationOrder } from "../../reservation/normalized-reservation-order";
import { checkoutSummarySchema } from "../checkout-summary";
import { getCoworkCheckoutSummary } from "../checkout-summary-cowork";
import type { CoworkReservationQuote } from "../reservation-quote-cowork";
import { makeCheckoutDetailsSchema } from "./checkout-details-base";

export const coworkCheckoutDetailsSchema = makeCheckoutDetailsSchema({
  reservation: coworkReservationDetailsSchema,
  paymentFields: {
    summary: checkoutSummarySchema,
  },
});

export type CoworkCheckoutDetails = typeof coworkCheckoutDetailsSchema.Type;

export const getCoworkCheckoutDetails = (input: {
  readonly locale: Locale;
  readonly reservation: NormalizedCoworkReservationOrder;
  readonly quote: CoworkReservationQuote;
  readonly legalEvidence: CoworkCheckoutDetails["legal"];
}): CoworkCheckoutDetails => ({
  locale: input.locale,
  reservation: getCoworkReservationDetails(input.reservation),
  payment: {
    expectedPrice: input.quote.payment.expectedPrice,
    undiscountedPrice: input.quote.payment.undiscountedPrice,
    discounts: input.quote.payment.discounts,
    summary: getCoworkCheckoutSummary(input.reservation, input.quote),
  },
  legal: input.legalEvidence,
});
