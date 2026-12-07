import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { coworkReservationPath } from "@deskohub/workspace-admin-api/cowork-booking-link";
import { Match } from "effect";
import type { WorkspaceReservationKind } from "./reservation-kind";

export { coworkReservationPath };
export const meetingRoomReservationPath = "/reservation/meeting-room";
export const tableReservationPath = "/reservation/table";
export const officeReservationPath = "/reservation/office";
export const reservationAccessPath = "/reservation/access";
export const reservationInvoicePath = "/reservation/invoice";
export const reservationStatusPath = "/reservation/status";

export const getCoworkReservationPath = (locale: Locale) =>
  `/${locale}${coworkReservationPath}`;

export const getMeetingRoomReservationPath = (locale: Locale) =>
  `/${locale}${meetingRoomReservationPath}`;

export const getOfficeReservationPath = (locale: Locale) =>
  `/${locale}${officeReservationPath}`;

export const getReservationStartPath = (
  locale: Locale,
  kind: WorkspaceReservationKind,
  searchParams?: URLSearchParams
) => withSearchParams(`/${locale}${getReservationPath(kind)}`, searchParams);

/**
 * A reservation page path without a locale prefix, for links shared outside
 * the app: the proxy opens them in the recipient's language.
 */
export const getShareableReservationStartPath = (
  kind: WorkspaceReservationKind,
  searchParams?: URLSearchParams
) => withSearchParams(getReservationPath(kind), searchParams);

const getReservationPath = (kind: WorkspaceReservationKind) =>
  Match.value({ kind }).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: () => coworkReservationPath,
      "meeting-room": () => meetingRoomReservationPath,
      office: () => officeReservationPath,
      table: () => tableReservationPath,
    })
  );

const withSearchParams = (path: string, searchParams?: URLSearchParams) =>
  searchParams?.size ? `${path}?${searchParams}` : path;
