import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  getWorkspaceMeetingRoomDurationLabel,
  getWorkspaceProductMonitorTitle,
  getWorkspaceProductTierTitle,
} from "../checkout/product-catalog.i18n";
import type { WorkspaceReservationKind } from "./reservation-kind";
import {
  makeReservationProductFamilies,
  type ReservationProductProperty as ReservationProductCatalogProperty,
} from "./reservation-product-descriptor";

export type ReservationProductProperty =
  ReservationProductCatalogProperty<Locale>;

/**
 * The reservation product catalog as audiences see it, with names from the
 * checkout i18n catalog.
 */
export const reservationProductFamilies =
  makeReservationProductFamilies<Locale>({
    tier: getWorkspaceProductTierTitle,
    monitor: getWorkspaceProductMonitorTitle,
    meetingRoomDuration: getWorkspaceMeetingRoomDurationLabel,
  });

export const reservationProductProperty = (
  family: WorkspaceReservationKind,
  property: string
): ReservationProductProperty | undefined =>
  reservationProductFamilies[family].properties.find(
    ({ id }) => id === property
  );
