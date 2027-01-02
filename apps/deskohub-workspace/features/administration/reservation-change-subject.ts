import type { AdministrationReservationPaymentFactsType } from "@deskohub/workspace-admin-api";
import type { Locale } from "@/features/i18n";
import type { AdministrationReservationDetail } from "./administration.service";
import { getAdministrationCustomerName } from "./customer-presentation";
import { formatAdministrationReservationDate } from "./formatters";
import { m } from "./i18n";
import { getAdministrationReservationProductTitle } from "./reservation-product";

/** Whose reservation a cancellation or restoration is about, and its money. */
export type ReservationChangeSubject = {
  /** Worded on the server, whose dates the browser may space differently. */
  readonly customer: string;
  readonly product: string;
  readonly when: string;
  /** Null from a backend that predates them. */
  readonly paymentFacts: AdministrationReservationPaymentFactsType | null;
  /**
   * Stands for all of the above. The change sends it back, and the server
   * refuses when any of them differs by then. Null from a backend that
   * predates it.
   */
  readonly factsVersion: string | null;
};

/** What a dialog that cancels or restores the reservation shows of it. */
export const getReservationChangeSubject = (
  {
    factsVersion,
    paymentFacts,
    reservation,
  }: Pick<AdministrationReservationDetail, "factsVersion" | "paymentFacts"> & {
    readonly reservation: Pick<
      AdministrationReservationDetail["reservation"],
      "customer" | "product"
    > &
      Parameters<typeof formatAdministrationReservationDate>[0];
  },
  locale: Locale
): ReservationChangeSubject => ({
  customer: reservation.customer
    ? getAdministrationCustomerName(reservation.customer, locale)
    : m.administrationReservationCustomerDetailsUnavailable({}, { locale }),
  product: getAdministrationReservationProductTitle(
    reservation.product,
    locale
  ),
  when:
    formatAdministrationReservationDate(reservation, locale) ??
    m.administrationReservationUnavailable({}, { locale }),
  paymentFacts,
  factsVersion,
});
