import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import type { NormalizedOfficeReservationOrder } from "../../reservation/normalized-reservation-order";
import {
  getOfficeReservationDetails,
  officeReservationDetailsSchema,
} from "../../reservation/office-reservation-pricing";
import type { OfficeReservationQuote } from "../reservation-quote-office";
import { officeReservationQuoteItemSchema } from "../reservation-quote-office";
import { makeCheckoutDetailsSchema } from "./checkout-details-base";

export const officeCheckoutDetailsSchema = makeCheckoutDetailsSchema({
  reservation: officeReservationDetailsSchema,
  paymentFields: {
    items: Schema.Array(officeReservationQuoteItemSchema),
  },
});

export type OfficeCheckoutDetails = typeof officeCheckoutDetailsSchema.Type;

export const getOfficeCheckoutDetails = (input: {
  readonly locale: Locale;
  readonly reservation: NormalizedOfficeReservationOrder;
  readonly quote: OfficeReservationQuote;
  readonly legalEvidence: OfficeCheckoutDetails["legal"];
}): OfficeCheckoutDetails => ({
  locale: input.locale,
  reservation: getOfficeReservationDetails(input.reservation),
  payment: {
    expectedPrice: input.quote.payment.expectedPrice,
    undiscountedPrice: input.quote.payment.undiscountedPrice,
    discounts: input.quote.payment.discounts,
    items: input.quote.items,
  },
  legal: input.legalEvidence,
});
