import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { Match } from "effect";
import { workspaceSiteConstants } from "../../shared/utils/site-constants";
import {
  isMeetingRoomWholeDayReservationDuration,
  type MeetingRoomReservationDuration,
} from "../reservation/meeting-room-reservation-duration";
import type { StoredWorkspaceReservationDetails } from "../reservation/persistence-contracts";
import {
  type WorkspaceCoworkProductTier,
  type WorkspaceProductMonitorOption,
  type WorkspaceProductMonitorResolution,
  workspaceProductMonitorSetups,
} from "./product-catalog";

type WorkspaceProductMessage = (
  inputs: Record<string, never>,
  options: { readonly locale: Locale }
) => string;
type WorkspaceProductTierPerkMarker = "bullet" | "plus";

/** A message naming the Open Space cut-off, filled in from the site constants. */
const withOpenSpaceUsableUntil =
  (
    message: (
      inputs: { readonly until: string },
      options: { readonly locale: Locale }
    ) => string
  ): WorkspaceProductMessage =>
  (_inputs, options) =>
    message(
      { until: workspaceSiteConstants.openingHours.openSpaceUsableUntil },
      options
    );

export type WorkspaceProductTierCardMessages = {
  readonly description: WorkspaceProductMessage;
  readonly perksLabel: WorkspaceProductMessage;
  readonly perks: readonly {
    readonly message: WorkspaceProductMessage;
    readonly highlighted?: boolean;
    readonly marker?: WorkspaceProductTierPerkMarker;
  }[];
};

export const workspaceProductTierMessages = {
  "open-space": {
    title: m.reservationOpenSpaceTitle,
    description: withOpenSpaceUsableUntil(m.reservationOpenSpaceDescription),
  },
  "reserved-desk": {
    title: m.reservationReservedDeskTitle,
    description: m.reservationReservedDeskDescription,
  },
  basic: {
    title: m.reservationTierBasicTitle,
    description: m.reservationTierBasicDescription,
  },
  plus: {
    title: m.reservationTierCoworkTitle,
    description: m.reservationTierCoworkDescription,
  },
  profi: {
    title: m.reservationTierProfiTitle,
    description: m.reservationTierProfiDescription,
  },
} satisfies Record<
  WorkspaceCoworkProductTier,
  {
    readonly title: WorkspaceProductMessage;
    readonly description: WorkspaceProductMessage;
  }
>;

export const workspaceProductTierCardMessages = {
  "open-space": {
    description: withOpenSpaceUsableUntil(m.reservationOpenSpaceBulletDesk),
    perksLabel: m.reservationTierPerksLabel,
    perks: [{ message: m.reservationOpenSpacePerkWifi }],
  },
  "reserved-desk": {
    description: m.reservationReservedDeskBulletDesk,
    perksLabel: m.reservationTierPerksLabel,
    perks: [
      { message: m.reservationReservedDeskPerkAccess, highlighted: true },
      { message: m.reservationReservedDeskPerkCoffee },
      { message: m.reservationReservedDeskPerkMonitor, marker: "plus" },
    ],
  },
  basic: {
    description: m.reservationTierBasicBulletDesk,
    perksLabel: m.reservationTierPerksLabel,
    perks: [{ message: m.reservationTierBasicPerkWifi }],
  },
  plus: {
    description: m.reservationTierCoworkBulletDesk,
    perksLabel: m.reservationTierPerksLabel,
    perks: [
      { message: m.reservationTierPerkAllBasic, highlighted: true },
      { message: m.reservationTierPerkFreeCoffee, marker: "plus" },
    ],
  },
  profi: {
    description: m.reservationTierProfiBulletDesk,
    perksLabel: m.reservationTierPerksLabel,
    perks: [
      { message: m.reservationTierPerkAllCowork, highlighted: true },
      { message: m.reservationTierPerkProSetup, marker: "plus" },
    ],
  },
} satisfies Record<
  WorkspaceCoworkProductTier,
  WorkspaceProductTierCardMessages
>;

export const workspaceProductMonitorDescriptionMessages = {
  "2x27-qhd": m.reservationMonitor2x27QhdDescription,
  "2x32-qhd": m.reservationMonitor2x32QhdDescription,
  "2x27-4k": m.reservationMonitor2x27FourKDescription,
  "2x32-4k": m.reservationMonitor2x32FourKDescription,
} satisfies Record<WorkspaceProductMonitorOption, WorkspaceProductMessage>;

const workspaceProductMonitorResolutionLabels = {
  qhd: "QHD",
  "4k": "4K",
} satisfies Record<WorkspaceProductMonitorResolution, string>;

export const getWorkspaceProductMessage = (
  message: WorkspaceProductMessage,
  locale: Locale
) => message({}, { locale });

export const getWorkspaceProductTierTitle = (
  tier: WorkspaceCoworkProductTier,
  locale: Locale
) =>
  getWorkspaceProductMessage(workspaceProductTierMessages[tier].title, locale);

export const getWorkspaceMeetingRoomProductTitle = (locale: Locale) =>
  getWorkspaceProductMessage(m.reservationTierMeetingRoomTitle, locale);

export const getWorkspaceOfficeProductTitle = (locale: Locale) =>
  getWorkspaceProductMessage(m.reservationOfficeProductTitle, locale);

export const getWorkspaceTableProductTitle = (locale: Locale) =>
  getWorkspaceProductMessage(m.reservationTableProductTitle, locale);

/** The catalog name of the product a stored reservation booked. */
export const getReservationProductTitle = (
  details: StoredWorkspaceReservationDetails,
  locale: Locale
) =>
  Match.value(details).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ entryTier }) =>
        getWorkspaceProductTierTitle(entryTier, locale),
      "meeting-room": () => getWorkspaceMeetingRoomProductTitle(locale),
      office: () => getWorkspaceOfficeProductTitle(locale),
      table: () => getWorkspaceTableProductTitle(locale),
    })
  );

export const getWorkspaceProductMonitorTitle = (
  option: WorkspaceProductMonitorOption,
  locale: Locale
) => {
  const { count, sizeInches, resolution } =
    workspaceProductMonitorSetups[option];

  return m.reservationMonitorSetupTitle(
    {
      count,
      size: new Intl.NumberFormat(locale, {
        style: "unit",
        unit: "inch",
        unitDisplay: "narrow",
      }).format(sizeInches),
      resolution: workspaceProductMonitorResolutionLabels[resolution],
    },
    { locale }
  );
};

export const getWorkspaceMeetingRoomDurationLabel = (
  duration: MeetingRoomReservationDuration,
  locale: Locale
) => {
  if (isMeetingRoomWholeDayReservationDuration(duration)) {
    return m.reservationMeetingRoomDurationWholeDay({}, { locale });
  }

  return m.reservationMeetingRoomDurationHours(
    { count: duration.amount },
    { locale }
  );
};

export const getWorkspaceMeetingRoomDurationTitle = (
  duration: MeetingRoomReservationDuration,
  locale: Locale
) =>
  m.checkoutSummaryItemMeetingRoom(
    {
      duration: getWorkspaceMeetingRoomDurationLabel(duration, locale),
    },
    { locale }
  );
