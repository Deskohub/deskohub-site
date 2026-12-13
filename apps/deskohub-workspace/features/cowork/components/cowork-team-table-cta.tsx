import { formatDisjunctiveList } from "@deskohub/i18n";
import { ArrowRight } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { getTableBaseAmount } from "@/features/checkout/table-product-catalog";
import { type Locale, m } from "@/features/i18n";
import { getReservationStartPath } from "@/features/reservation/routes";
import teamTableArtwork from "@/features/team-table/assets/team-table.png";
import { formatMoney, type Money } from "@/shared/money/money";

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
  readonly minBookingAmount: Money;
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

  let minBookingAmount: Money | undefined;
  for (const seats of seatCounts) {
    const amount = getTableBaseAmount(seats);
    if (amount.value <= 0) continue;
    if (
      minBookingAmount === undefined ||
      amount.value < minBookingAmount.value
    ) {
      minBookingAmount = amount;
    }
  }
  if (minBookingAmount === undefined) return undefined;

  return {
    seatCounts,
    minBookingAmount,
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
  const fromPrice = formatMoney(offer.minBookingAmount, locale);
  const searchParams = selectedDate
    ? new URLSearchParams({ date: selectedDate })
    : undefined;
  const href = getReservationStartPath(locale, "table", searchParams);

  return (
    <div
      data-cowork-team-table-cta=""
      className="@container rounded-2xl border border-sunset-yellow/55 bg-sunset-yellow/15 px-3 py-3 text-navy-blue"
    >
      <div className="grid grid-cols-[34%_minmax(0,1fr)] items-center gap-x-2 gap-y-2 @md:grid-cols-[8rem_minmax(0,1fr)_auto] @md:gap-x-4 @md:pr-2">
        <Image
          alt=""
          src={teamTableArtwork}
          width={128}
          height={96}
          className="row-span-2 h-auto w-full @md:row-span-1"
        />
        <div className="min-w-0">
          <p className="text-sm font-semibold leading-tight text-navy-blue">
            {m.coworkTeamTableCtaHeading({}, { locale })}
          </p>
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs font-medium leading-tight text-navy-blue/75">
            <span>
              <ChairIcon className="mr-1 inline-block size-3.5 align-baseline text-burned-orange sm:size-3.75" />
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
        <Link
          href={href}
          className="inline-flex max-w-full items-center justify-self-start gap-1.5 rounded-full bg-burned-orange px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-burned-orange/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-burned-orange"
        >
          {m.coworkTeamTableCtaAction({}, { locale })}
          <ArrowRight aria-hidden="true" className="size-3.5 shrink-0" />
        </Link>
      </div>
    </div>
  );
}
