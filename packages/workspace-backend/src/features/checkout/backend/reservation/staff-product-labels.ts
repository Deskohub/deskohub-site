import * as m from "@deskohub/i18n/paraglide/messages";
import {
  type WorkspaceCoworkProductTier,
  type WorkspaceProductMonitorOption,
  workspaceProductMonitorSetups,
} from "@deskohub/workspace-domain/features/checkout/product-catalog";
import {
  isMeetingRoomWholeDayReservationDuration,
  type MeetingRoomReservationDuration,
} from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-duration";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";

const tierTitles = {
  "open-space": m.reservationOpenSpaceTitle,
  "reserved-desk": m.reservationReservedDeskTitle,
  basic: m.reservationTierBasicTitle,
  plus: m.reservationTierCoworkTitle,
  profi: m.reservationTierProfiTitle,
};

export const getWorkspaceProductTierTitle = (
  tier: WorkspaceCoworkProductTier
) => tierTitles[tier]({}, { locale: staffLocale });

export const getWorkspaceMeetingRoomProductTitle = () =>
  m.reservationTierMeetingRoomTitle({}, { locale: staffLocale });

export const getWorkspaceOfficeProductTitle = () =>
  m.reservationOfficeProductTitle({}, { locale: staffLocale });

export const getWorkspaceTableProductTitle = () =>
  m.reservationTableProductTitle({}, { locale: staffLocale });

const monitorResolutionLabels = { qhd: "QHD", "4k": "4K" };

export const getWorkspaceProductMonitorTitle = (
  option: WorkspaceProductMonitorOption
) => {
  const { count, sizeInches, resolution } =
    workspaceProductMonitorSetups[option];
  const size = new Intl.NumberFormat(staffLocale, {
    style: "unit",
    unit: "inch",
    unitDisplay: "narrow",
  }).format(sizeInches);
  return m.reservationMonitorSetupTitle(
    { count, size, resolution: monitorResolutionLabels[resolution] },
    { locale: staffLocale }
  );
};

export const getWorkspaceMeetingRoomDurationLabel = (
  duration: MeetingRoomReservationDuration
) =>
  isMeetingRoomWholeDayReservationDuration(duration)
    ? m.reservationMeetingRoomDurationWholeDay({}, { locale: staffLocale })
    : m.reservationMeetingRoomDurationHours(
        { count: duration.amount },
        { locale: staffLocale }
      );
