import { Array as Arr } from "effect";
import type { normalizedOfficeReservationOrderSchema } from "../reservation/normalized-reservation-order";
import { getWorkspaceOfficeProductIdentity } from "../reservation/office-reservation";
import {
  type CheckoutSummary,
  checkoutSummaryDiscountSchema,
  checkoutSummaryOrderSectionSchema,
  checkoutSummarySchema,
  checkoutSummaryTotalSectionSchema,
} from "./checkout-summary";
import {
  officeCheckoutSummaryDiscountedProductItemSchema,
  officeCheckoutSummaryProductItemSchema,
} from "./checkout-summary-office-item";
import {
  getWorkspaceOfficeAccessPrice,
  getWorkspaceOfficeSeatPrice,
} from "./product-catalog";
import { getWorkspaceProductKey } from "./product-identity";
import {
  getOfficeSeatsAmount,
  type OfficeReservationQuote,
} from "./reservation-quote-schema";

/** The dates, seats and public price of the office hold reopened from Pay. */
export type HeldOfficePrice = Pick<
  typeof normalizedOfficeReservationOrderSchema.Type,
  "startsOn" | "endsOn" | "seats"
> & { readonly summary: CheckoutSummary };

export const getOfficeCheckoutSummary = (
  quote: OfficeReservationQuote
): CheckoutSummary => {
  const [item] = quote.items;
  const product = getWorkspaceOfficeProductIdentity({
    dayCount: item.dayCount,
    seats: item.seats,
  });
  const key = `product:${getWorkspaceProductKey(product)}` as const;
  const summaryDiscounts = quote.payment.discounts.map(({ amount, discount }) =>
    checkoutSummaryDiscountSchema.make({ amount, discount })
  );
  const shared = {
    key,
    product,
    dayCount: item.dayCount,
    seats: item.seats,
    accessAmount: item.accessAmount,
    seatAmount: item.seatAmount,
    seatsAmount: getOfficeSeatsAmount(item),
    dailyAccessRate: getWorkspaceOfficeAccessPrice(1),
    dailySeatRate: getWorkspaceOfficeSeatPrice(1),
  };
  const productItem = Arr.isReadonlyArrayNonEmpty(summaryDiscounts)
    ? officeCheckoutSummaryDiscountedProductItemSchema.make({
        ...shared,
        amount: quote.payment.expectedPrice,
        originalAmount: quote.payment.undiscountedPrice,
        discounts: summaryDiscounts,
      })
    : officeCheckoutSummaryProductItemSchema.make({
        ...shared,
        amount: quote.payment.undiscountedPrice,
      });
  const orderSection = checkoutSummaryOrderSectionSchema.make({
    key: "order",
    items: [productItem],
    total: quote.payment.expectedPrice,
  });
  const totalSection = checkoutSummaryTotalSectionSchema.make({
    key: "total",
    items: [{ key: "total:final", amount: quote.payment.expectedPrice }],
    total: quote.payment.expectedPrice,
  });

  return checkoutSummarySchema.make({
    sections: [orderSection, totalSection],
    total: quote.payment.expectedPrice,
  });
};

/** Office edit shows public price details and sends them back for comparison. */
export const getOfficeEditPriceSummary = (quote: OfficeReservationQuote) =>
  getOfficeCheckoutSummary({
    ...quote,
    payment: {
      ...quote.payment,
      discounts: quote.payment.discounts.map(
        ({
          discount: { staffLabel: _staffLabel, ...discount },
          ...applied
        }) => ({
          ...applied,
          discount,
        })
      ),
    },
  });
