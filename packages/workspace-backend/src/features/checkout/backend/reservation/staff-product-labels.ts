import catalog from "@deskohub/i18n/messages/reservations/cs-CZ.json" with {
  type: "json",
};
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
  "open-space": catalog.reservationOpenSpaceTitle,
  "reserved-desk": catalog.reservationReservedDeskTitle,
  basic: catalog.reservationTierBasicTitle,
  plus: catalog.reservationTierCoworkTitle,
  profi: catalog.reservationTierProfiTitle,
} satisfies Record<WorkspaceCoworkProductTier, string>;

export const getWorkspaceProductTierTitle = (
  tier: WorkspaceCoworkProductTier
) => tierTitles[tier];

export const getWorkspaceMeetingRoomProductTitle = () =>
  catalog.reservationTierMeetingRoomTitle;

export const getWorkspaceOfficeProductTitle = () =>
  catalog.reservationOfficeProductTitle;

export const getWorkspaceTableProductTitle = () =>
  catalog.reservationTableProductTitle;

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
  return catalog.reservationMonitorSetupTitle
    .replace("{count}", String(count))
    .replace("{size}", size)
    .replace("{resolution}", monitorResolutionLabels[resolution]);
};

const hoursPluralRules = new Intl.PluralRules(staffLocale);
const hours = catalog.reservationMeetingRoomDurationHours[0]?.match;

export const getWorkspaceMeetingRoomDurationLabel = (
  duration: MeetingRoomReservationDuration
) => {
  if (isMeetingRoomWholeDayReservationDuration(duration)) {
    return catalog.reservationMeetingRoomDurationWholeDay;
  }
  const category = hoursPluralRules.select(duration.amount);
  const templates = {
    one: hours?.["countPlural=one"],
    few: hours?.["countPlural=few"],
  };
  const template =
    category === "one" || category === "few"
      ? templates[category]
      : hours?.["countPlural=other"];
  return (
    template?.replace("{count}", String(duration.amount)) ??
    String(duration.amount)
  );
};
