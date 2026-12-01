import type { Locale } from "@/features/i18n";
import { getCoworkReservationInterval } from "@/features/reservation/cowork-reservation";
import { overnightCoworkStayTiers } from "@/features/reservation/cowork-stay";
import { formatReservationDisplayDateTimeRange } from "@/features/reservation/reservation-date";

/**
 * An overnight cowork stay from its arrival `date`, as the exact Prague start
 * and end the customer holds the desk between. Every overnight tier shares
 * the same noon-to-noon interval.
 */
export const formatCoworkOvernightStay = (date: string, locale: Locale) => {
  const { startsAt, endsAt } = getCoworkReservationInterval(
    overnightCoworkStayTiers[0],
    date,
    "overnight"
  );
  return formatReservationDisplayDateTimeRange(
    Temporal.Instant.from(startsAt),
    Temporal.Instant.from(endsAt),
    locale
  );
};
