import { type Locale, m } from "@/features/i18n";
import {
  getOfficeReservationPath,
  getReservationStartPath,
} from "@/features/reservation/routes";

export const siteHeaderSectionIds = {
  overview: "overview",
  ttrpg: "ttrpg",
  events: "events",
  locationMap: "location-map",
} as const;

type SiteHeaderMenuItemId =
  | "locationMap"
  | "coworking"
  | "meetingRoom"
  | "office"
  | "teamTable"
  | "pricing"
  | "gallery"
  | "team"
  | "faq"
  | "contact";

export type SiteHeaderLink = {
  readonly id: SiteHeaderMenuItemId;
  readonly label: string;
  readonly href: string;
};

export type SiteHeaderMenuItem =
  | SiteHeaderLink
  | {
      readonly id: "reserve";
      readonly label: string;
      readonly items: readonly SiteHeaderLink[];
    };

export type DisabledSiteHeaderMenuItems = Partial<
  Record<SiteHeaderMenuItemId, boolean>
>;

/**
 * The full header's primary navigation. Kept free of server modules so the
 * header's browser tests measure the same menu production renders.
 */
export const createSiteHeaderLinks = (
  locale: Locale,
  disabledMenuItems: DisabledSiteHeaderMenuItems = {}
): SiteHeaderMenuItem[] => {
  const localePath = `/${locale}`;
  const reservationLinks = (
    [
      {
        id: "coworking",
        label: m.landingNavCoworking({}, { locale }),
        href: `${localePath}/coworking`,
      },
      {
        id: "meetingRoom",
        label: m.landingNavMeetingRoom({}, { locale }),
        href: `${localePath}/meeting-room`,
      },
      {
        id: "office",
        label: m.landingNavPrivateOffice({}, { locale }),
        href: getOfficeReservationPath(locale),
      },
      {
        id: "teamTable",
        label: m.reservationTableProductTitle({}, { locale }),
        href: getReservationStartPath(locale, "table"),
      },
    ] satisfies SiteHeaderLink[]
  ).filter(({ id }) => disabledMenuItems[id] !== true);

  const items: SiteHeaderMenuItem[] = [
    ...(reservationLinks.length > 0
      ? [
          {
            id: "reserve" as const,
            label: m.bookingWidgetReserve({}, { locale }),
            items: reservationLinks,
          },
        ]
      : []),
    {
      id: "locationMap",
      label: m.landingNavWhereToFindUs({}, { locale }),
      href: `${localePath}#${siteHeaderSectionIds.locationMap}`,
    },
    {
      id: "pricing",
      label: m.landingNavPricing({}, { locale }),
      href: `${localePath}/pricing`,
    },
    {
      id: "gallery",
      label: m.landingNavGallery({}, { locale }),
      href: `${localePath}/gallery`,
    },
    {
      id: "team",
      label: m.landingNavOurTeam({}, { locale }),
      href: `${localePath}/team`,
    },
    {
      id: "faq",
      label: m.landingNavFaq({}, { locale }),
      href: `${localePath}/faq`,
    },
    {
      id: "contact",
      label: m.landingNavContactLabel({}, { locale }),
      href: `${localePath}/contact`,
    },
  ];

  return items.filter(
    (item) => "items" in item || disabledMenuItems[item.id] !== true
  );
};
