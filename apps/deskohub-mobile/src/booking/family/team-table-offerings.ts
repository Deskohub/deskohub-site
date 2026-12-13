import type { CustomerTeamTableOfferings } from "@deskohub/workspace-customer-api";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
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

export const teamTableCapacityLabel = (seats: number, locale: AppLocale) =>
  m.booking_team_table_for_seats({ seats }, { locale });

/**
 * The regular price of each hour after the first. Servers that predate the
 * field omit it; their one-hour price is CZK 60/seat base and CZK 20/seat
 * usage, so the usage hour is a quarter of it.
 */
export const teamTableFollowingHourPrice = ({
  price,
  followingHourPrice,
}: TeamTableOffering): TeamTableOffering["price"] =>
  followingHourPrice ?? { ...price, value: Math.round(price.value / 4) };

export const teamTableRateLines = (
  offering: TeamTableOffering,
  locale: AppLocale
) => {
  const followingHourPrice = teamTableFollowingHourPrice(offering);
  const price = formatMoney(offering.price, locale);
  if (followingHourPrice.value === 0) {
    return {
      primary: m.booking_team_table_reservation_rate({ price }, { locale }),
    };
  }
  return {
    primary: m.booking_team_table_first_hour_rate({ price }, { locale }),
    followingHour: m.booking_team_table_following_hour_rate(
      { price: formatMoney(followingHourPrice, locale) },
      { locale }
    ),
  };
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
