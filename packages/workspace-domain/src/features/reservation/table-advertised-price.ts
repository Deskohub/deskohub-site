import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { TableAdvertisedPriceRequest } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { getTableAdvertisedPriceReservation } from "@deskohub/workspace-domain/features/reservation/table-reservation";
import { getTableReservationInterval } from "@deskohub/workspace-domain/features/reservation/table-reservation-time";

/**
 * The public price request for the smallest booking of a table size: its
 * first hour on a date, without any submitted code.
 */
export const getTableOfferAdvertisedPriceRequest = ({
  date,
  locale,
  seats,
}: {
  readonly date: string;
  readonly locale: Locale;
  readonly seats: number;
}): TableAdvertisedPriceRequest | undefined => {
  const interval = getTableReservationInterval(date, "09:00", "10:00");
  return interval
    ? {
        locale,
        reservation: getTableAdvertisedPriceReservation({
          kind: "table",
          seats,
          ...interval,
        }),
      }
    : undefined;
};
