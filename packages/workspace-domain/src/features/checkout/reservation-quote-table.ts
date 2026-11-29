import { Effect } from "effect";
import { currencyCZK } from "../../shared/money/currencies";
import type { DiscountQuote } from "../discounts/contracts";
import type { TableReservationDetails } from "../reservation/table-reservation-pricing";
import { getTableReservationDurationMinutes } from "../reservation/table-reservation-time";
import { getReservationQuoteFingerprint } from "./reservation-quote-fingerprint";
import {
  getTableBaseAmount,
  getTableUsageAmount,
} from "./table-product-catalog";

export {
  type TableReservationQuote,
  tableReservationQuoteItemSchema,
  tableReservationQuoteSchema,
} from "./reservation-quote-schema";

export const getTableReservationQuote = (
  reservation: TableReservationDetails,
  { discountQuote }: { readonly discountQuote?: DiscountQuote } = {}
) => {
  const { seats } = reservation;
  const durationMinutes = getTableReservationDurationMinutes(reservation);
  const baseAmount = getTableBaseAmount(seats);
  const usageAmount = getTableUsageAmount(seats, durationMinutes);
  const undiscountedPrice = currencyCZK(baseAmount.value + usageAmount.value);

  return Effect.succeed({
    items: [
      { type: "table-base", seats, amount: baseAmount },
      { type: "table-usage", durationMinutes, amount: usageAmount },
    ] as const,
    payment: {
      undiscountedPrice,
      expectedPrice: discountQuote?.discountedSubtotal ?? undiscountedPrice,
      discounts: discountQuote?.discounts ?? [],
    },
  });
};

export const buildTableReservationQuote = Effect.fn(
  "buildTableReservationQuote"
)(function* (
  reservation: TableReservationDetails,
  options: { readonly discountQuote?: DiscountQuote } = {}
) {
  const quote = yield* getTableReservationQuote(reservation, options);
  return {
    ...quote,
    fingerprint: getReservationQuoteFingerprint(reservation, quote),
  };
});
