import { Armchair, ArrowRight, Table2 } from "lucide-react";
import Link from "next/link";
import { getTableBaseAmount } from "@/features/checkout/table-product-catalog";
import { type Locale, m } from "@/features/i18n";
import { getReservationStartPath } from "@/features/reservation/routes";
import { formatMoney, type Money } from "@/shared/money/money";

export type CoworkTeamTableOffer = {
  readonly seatCounts: ReadonlyArray<number>;
  readonly minBaseAmount: Money;
};

export const buildCoworkTeamTableOffer = (
  capacities: ReadonlyArray<number>
): CoworkTeamTableOffer | undefined => {
  const seatCounts = [
    ...new Set(
      capacities.filter((seats) => Number.isInteger(seats) && seats > 0)
    ),
  ].sort((a, b) => a - b);
  if (seatCounts.length === 0) return undefined;

  let minBaseAmount: Money | undefined;
  for (const seats of seatCounts) {
    const amount = getTableBaseAmount(seats);
    if (amount.value <= 0) continue;
    if (minBaseAmount === undefined || amount.value < minBaseAmount.value) {
      minBaseAmount = amount;
    }
  }
  if (minBaseAmount === undefined) return undefined;

  return {
    seatCounts,
    minBaseAmount,
  };
};

export function CoworkTeamTableCta({
  locale,
  offer,
  selectedDate,
}: {
  readonly locale: Locale;
  readonly offer: CoworkTeamTableOffer;
  readonly selectedDate?: string;
}) {
  const seatList = offer.seatCounts.join(", ");
  const fromPrice = formatMoney(offer.minBaseAmount, locale);
  const searchParams = selectedDate
    ? new URLSearchParams({ date: selectedDate })
    : undefined;
  const href = getReservationStartPath(locale, "table", searchParams);

  return (
    <div
      data-cowork-team-table-cta=""
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 rounded-2xl border border-sunset-yellow/55 bg-sunset-yellow/15 px-4 py-3 text-navy-blue"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Table2
          aria-hidden="true"
          className="size-5 shrink-0 text-burned-orange"
        />
        <div className="min-w-0">
          <p className="text-sm font-semibold leading-snug text-navy-blue">
            {m.coworkTeamTableCtaHeading({}, { locale })}
          </p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-medium text-navy-blue/75">
            <span className="inline-flex items-center gap-1">
              <Armchair
                aria-hidden="true"
                className="size-3.5 shrink-0 text-burned-orange"
              />
              <span aria-hidden="true">{seatList}</span>
              <span className="sr-only">
                {m.coworkTeamTableCtaSeatsLabel(
                  { seats: seatList },
                  { locale }
                )}
              </span>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {m.coworkTeamTableCtaFromPrice({ price: fromPrice }, { locale })}
            </span>
          </p>
        </div>
      </div>

      <Link
        href={href}
        className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-burned-orange px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-burned-orange/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-burned-orange"
      >
        {m.coworkTeamTableCtaAction({}, { locale })}
        <ArrowRight aria-hidden="true" className="size-3.5 shrink-0" />
      </Link>
    </div>
  );
}
