import { formatDisjunctiveList } from "@deskohub/i18n";
import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { type Locale, m } from "@/features/i18n";
import { getReservationStartPath } from "@/features/reservation/routes";
import { getTableFirstHourAmount } from "@/features/team-table/team-table-hourly-price";
import { formatMoney, type Money } from "@/shared/money/money";

function PhysicalTableIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.65}
      viewBox="0 0 24 24"
    >
      <rect x="2" y="7" width="20" height="3.5" rx="1" />
      <path d="M4 10.5V19" />
      <path d="M20 10.5V19" />
      <path d="M7.5 10.5V16" />
      <path d="M16.5 10.5V16" />
    </svg>
  );
}

function ChairIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={2}
      viewBox="0 0 24 24"
    >
      <path d="M6 2l1.5 11" />
      <path d="M7.5 13h9.5" />
      <path d="M7.5 13v10" />
      <path d="M17 13v10" />
      <path d="M7.5 18h9.5" />
    </svg>
  );
}

export type CoworkTeamTableOffer = {
  readonly seatCounts: ReadonlyArray<number>;
  readonly minFirstHourAmount: Money;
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

  let minFirstHourAmount: Money | undefined;
  for (const seats of seatCounts) {
    const amount = getTableFirstHourAmount(seats);
    if (amount.value <= 0) continue;
    if (
      minFirstHourAmount === undefined ||
      amount.value < minFirstHourAmount.value
    ) {
      minFirstHourAmount = amount;
    }
  }
  if (minFirstHourAmount === undefined) return undefined;

  return {
    seatCounts,
    minFirstHourAmount,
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
  const seatList = formatDisjunctiveList(offer.seatCounts.map(String), locale);
  const fromPrice = formatMoney(offer.minFirstHourAmount, locale);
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
        <PhysicalTableIcon className="h-8 w-8 shrink-0 text-burned-orange sm:h-9 sm:w-9" />
        <div className="min-w-0">
          <p className="text-sm font-semibold leading-tight text-navy-blue">
            {m.coworkTeamTableCtaHeading({}, { locale })}
          </p>
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs font-medium leading-tight text-navy-blue/75">
            <span>
              <ChairIcon className="mr-1 inline-block size-3.5 align-baseline text-burned-orange sm:size-[15px]" />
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
