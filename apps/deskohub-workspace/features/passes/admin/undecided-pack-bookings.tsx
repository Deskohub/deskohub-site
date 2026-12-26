import { AdministrationLink } from "@/features/administration/admin-link";
import { administrationHref } from "@/features/administration/administration-href";
import { formatAdministrationPlainDate } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";

/**
 * The bookings a pack's cancellation waits for staff to decide, with a link to
 * the reservation, where they answer. Renders nothing without any.
 */
export function UndecidedPackBookings({
  bookings,
  locale,
}: {
  readonly bookings: readonly {
    readonly reservationId: string;
    readonly day: string;
  }[];
  readonly locale: Locale;
}) {
  if (bookings.length === 0) return null;
  return (
    <>
      <p>{m.passesUndecidedBookings({}, { locale })}</p>
      <ul className="list-disc pl-5">
        {bookings.map(({ reservationId, day }) => (
          <li key={reservationId}>
            <AdministrationLink
              className="font-semibold underline underline-offset-4"
              href={administrationHref(
                "/[locale]/admin/reservations/[reservationId]",
                { reservationId }
              )}
            >
              {formatAdministrationPlainDate(day, locale)}
            </AdministrationLink>
          </li>
        ))}
      </ul>
    </>
  );
}
