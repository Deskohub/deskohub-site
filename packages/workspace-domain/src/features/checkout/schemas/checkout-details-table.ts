import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import {
  getTableReservationDetails,
  type TableReservationDetails,
} from "../../reservation/table-reservation-pricing";
import { tableReservationDetailsSchema } from "../../reservation/table-reservation-product";
import type { TableReservationQuote } from "../reservation-quote-table";
import { tableReservationQuoteItemSchema } from "../reservation-quote-table";
import { makeCheckoutDetailsSchema } from "./checkout-details-base";

export const tableCheckoutDetailsSchema = makeCheckoutDetailsSchema({
  reservation: tableReservationDetailsSchema,
  paymentFields: {
    items: Schema.Array(tableReservationQuoteItemSchema),
  },
});

export type TableCheckoutDetails = typeof tableCheckoutDetailsSchema.Type;

export const getTableCheckoutDetails = (input: {
  readonly locale: Locale;
  readonly reservation: TableReservationDetails;
  readonly quote: TableReservationQuote;
  readonly legalEvidence: TableCheckoutDetails["legal"];
}): TableCheckoutDetails => ({
  locale: input.locale,
  reservation: getTableReservationDetails(input.reservation),
  payment: {
    expectedPrice: input.quote.payment.expectedPrice,
    undiscountedPrice: input.quote.payment.undiscountedPrice,
    discounts: input.quote.payment.discounts,
    items: input.quote.items,
  },
  legal: input.legalEvidence,
});
