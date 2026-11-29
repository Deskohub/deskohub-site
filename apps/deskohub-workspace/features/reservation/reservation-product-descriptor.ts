import {
  makeReservationProductFamilies,
  type ReservationProductProperty as ReservationProductCatalogProperty,
} from "@deskohub/workspace-domain/features/reservation/reservation-product-descriptor";
import {
  getWorkspaceMeetingRoomDurationLabel,
  getWorkspaceProductMonitorTitle,
  getWorkspaceProductTierTitle,
} from "@/features/checkout/product-catalog.i18n";
import type { Locale } from "@/features/i18n";
import type { WorkspaceReservationKind } from "@/features/reservation/reservation-kind";

export {
  isReservationProductPropertyId,
  type ReservationProductPropertyIds,
  reservationProductFilterSchema,
} from "@deskohub/workspace-domain/features/reservation/reservation-product-descriptor";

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
