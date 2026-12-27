import type { CustomerTeamTableOfferings } from "@deskohub/workspace-customer-api";
import type { PragueDate } from "../selection/prague-date";
import { advertisedPriceOn } from "./advertised-price";

type TeamTableOffering = CustomerTeamTableOfferings["offerings"][number];

export const teamTableCapacities = (
  offerings: CustomerTeamTableOfferings["offerings"]
): ReadonlyArray<TeamTableOffering> => {
  const bySeats = new Map<number, TeamTableOffering>();
  for (const offering of offerings) {
    bySeats.set(offering.product.seats, offering);
  }
  return [...bySeats.values()].sort(
    (first, second) => first.product.seats - second.product.seats
  );
};

export type TeamTableOfferSummary = {
  readonly seatCounts: ReadonlyArray<number>;
  /** The lowest first-hour price across the sizes. */
  readonly minFirstHourPrice: TeamTableOffering["price"];
};

export const teamTableOfferSummary = (
  offerings: CustomerTeamTableOfferings["offerings"],
  date?: PragueDate
): TeamTableOfferSummary | undefined => {
  const capacities = teamTableCapacities(offerings).filter(
    (offering) =>
      Number.isInteger(offering.product.seats) && offering.product.seats > 0
  );
  if (capacities.length === 0) return undefined;

  let minFirstHourPrice: TeamTableOffering["price"] | undefined;
  for (const offering of capacities) {
    const price =
      date === undefined
        ? offering.price
        : advertisedPriceOn(offering, date).price;
    if (!Number.isFinite(price.value) || price.value <= 0) continue;
    if (
      minFirstHourPrice === undefined ||
      price.value < minFirstHourPrice.value
    ) {
      minFirstHourPrice = price;
    }
  }
  if (minFirstHourPrice === undefined) return undefined;

  return {
    seatCounts: capacities.map((offering) => offering.product.seats),
    minFirstHourPrice,
  };
};
