import type { CustomerTeamTableOfferings } from "@deskohub/workspace-customer-api";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";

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

export const teamTableBasePrice = ({ price }: TeamTableOffering) => {
  // The one-hour regular price includes CZK 60/seat base and CZK 20/seat usage.
  const hourly = Math.round(price.value / 4);
  return { ...price, value: price.value - hourly };
};

export const teamTableRateLabel = (
  offering: TeamTableOffering,
  locale: AppLocale
) => {
  const { price } = offering;
  const hourly = Math.round(price.value / 4);
  return m.booking_team_table_rate(
    {
      base: formatMoney(teamTableBasePrice(offering), locale),
      hourly: formatMoney({ ...price, value: hourly }, locale),
    },
    { locale }
  );
};

export type TeamTableOfferSummary = {
  readonly seatCounts: ReadonlyArray<number>;
  readonly minBasePrice: TeamTableOffering["price"];
};

export const teamTableOfferSummary = (
  offerings: CustomerTeamTableOfferings["offerings"]
): TeamTableOfferSummary | undefined => {
  const capacities = teamTableCapacities(offerings).filter(
    (offering) =>
      Number.isInteger(offering.product.seats) && offering.product.seats > 0
  );
  if (capacities.length === 0) return undefined;

  let minBasePrice: TeamTableOffering["price"] | undefined;
  for (const offering of capacities) {
    const base = teamTableBasePrice(offering);
    if (!Number.isFinite(base.value) || base.value <= 0) continue;
    if (minBasePrice === undefined || base.value < minBasePrice.value) {
      minBasePrice = base;
    }
  }
  if (minBasePrice === undefined) return undefined;

  return {
    seatCounts: capacities.map((offering) => offering.product.seats),
    minBasePrice,
  };
};
