import type {
  CustomerAdvertisedPrice,
  CustomerOffering,
  CustomerTeamTableOfferings,
} from "@deskohub/workspace-customer-api";
import type { PragueDate } from "../selection/prague-date";

type Offering =
  | CustomerOffering
  | CustomerTeamTableOfferings["offerings"][number];

/** Catalog rates describe one day, one duration or a table's first hour.
 * A dated sale includes its final Prague day. The server quotes the full selection. */
export function advertisedPriceOn(
  offering: Offering,
  lastServiceDate: PragueDate
): CustomerAdvertisedPrice {
  const { advertisedPrice, price } = offering;
  if (
    !advertisedPrice.saleLastDay ||
    lastServiceDate <= advertisedPrice.saleLastDay
  )
    return advertisedPrice;
  // Office access always includes at least one reserved seat.
  let regular = price;
  if ("seatPrice" in offering) {
    const { seatPrice } = offering;
    const exponent = Math.max(price.exponent, seatPrice.exponent);
    regular = {
      ...price,
      exponent,
      value:
        price.value * 10 ** (exponent - price.exponent) +
        seatPrice.value * 10 ** (exponent - seatPrice.exponent),
    };
  }
  return { price: regular, discount: { ...regular, value: 0 } };
}

export function selectionRate(offering: CustomerOffering, date: PragueDate) {
  const { price, discount } = advertisedPriceOn(offering, date);
  return { price, ...(discount.value > 0 && { was: offering.price }) };
}
