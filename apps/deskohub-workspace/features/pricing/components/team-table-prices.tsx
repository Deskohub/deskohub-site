import { type Locale, m } from "@/features/i18n";
import { getReservationStartPath } from "@/features/reservation/routes";
import { GuardedLink as Link } from "@/shared/components/guarded-link";
import { Button } from "@/shared/components/ui/button";
import {
  getTeamTablePriceCopy,
  type TeamTablePrice,
} from "../team-table-price";
import { TeamTableOffersStructuredData } from "./team-table-offers-structured-data";

export function TeamTablePrices({
  locale,
  prices,
}: {
  readonly locale: Locale;
  readonly prices: ReadonlyArray<TeamTablePrice>;
}) {
  if (prices.length === 0) return null;

  return (
    <section aria-labelledby="pricing-team-table-title" className="mt-14">
      <h2 id="pricing-team-table-title" className="text-2xl sm:text-3xl">
        {m.reservationTableProductTitle({}, { locale })}
      </h2>
      <ul className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {prices.map((price) => {
          const {
            title,
            firstHourAmount,
            firstHourLabel,
            followingHour,
            sale,
          } = getTeamTablePriceCopy(price, locale);
          return (
            <li
              key={price.seats}
              className="flex flex-col rounded-2xl border border-white/14 bg-white/6 p-5"
            >
              <h3 className="text-base font-semibold text-white/86">{title}</h3>
              <p className="mt-3 flex flex-col">
                <span className="text-2xl font-semibold text-sunset-yellow">
                  {firstHourAmount}
                </span>
                <span className="text-sm text-white/72">{firstHourLabel}</span>
              </p>
              <p className="mt-3 self-start rounded-full bg-burned-orange/20 px-3 py-1 text-sm font-medium text-sunset-yellow">
                {followingHour}
              </p>
              {sale && (
                <p className="mt-3 text-sm leading-6 text-white/86">{sale}</p>
              )}
            </li>
          );
        })}
      </ul>
      <p className="mt-4 text-sm leading-6 text-white/72">
        {m.pricingTeamTableBillingNote({}, { locale })}
      </p>
      <Button asChild size="md" caps className="mt-5">
        <Link href={getReservationStartPath(locale, "table")}>
          {m.landingOfferingTeamTableBookingLink({}, { locale })}
        </Link>
      </Button>
      <TeamTableOffersStructuredData locale={locale} prices={prices} />
    </section>
  );
}
