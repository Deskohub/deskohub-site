import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { ReservationProductFilterType } from "@deskohub/workspace-admin-api";
import {
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
} from "@deskohub/workspace-domain/features/checkout/product-catalog.i18n";
import type { AudienceMessage } from "@deskohub/workspace-domain/features/email-campaigns/admin/audiences/audience-attribute-wording";
import type { ReservationProductPropertyIds } from "@deskohub/workspace-domain/features/reservation/reservation-product-descriptor";
import { nounInSentence } from "@deskohub/workspace-domain/shared/utils/text-case";

/** How the Admin UI names a product property, and counts a number one. */
type PropertyWording = {
  readonly label: AudienceMessage;
  readonly unit?: AudienceMessage<{ readonly count: number }>;
};

type CampaignReservationFamily = ReservationProductFilterType["family"];

const familyLabels: Readonly<
  Record<CampaignReservationFamily, (locale: Locale) => string>
> = {
  cowork: (locale) =>
    m.emailCampaignsAudienceProductFamilyCowork({}, { locale }),
  "meeting-room": getWorkspaceMeetingRoomProductTitle,
  office: getWorkspaceOfficeProductTitle,
};

const propertyWordings: {
  readonly [Family in CampaignReservationFamily]: {
    readonly [Property in ReservationProductPropertyIds[Family]]: PropertyWording;
  };
} = {
  cowork: {
    tier: { label: m.emailCampaignsAudienceProductPropertyTier },
    coffee: { label: m.emailCampaignsAudienceProductPropertyCoffee },
    monitor: { label: m.emailCampaignsAudienceProductPropertyMonitor },
  },
  "meeting-room": {
    offer: { label: m.emailCampaignsAudienceProductPropertyOffer },
  },
  office: {
    seats: {
      label: m.emailCampaignsAudienceProductPropertySeats,
      unit: m.emailCampaignsAudienceProductUnitSeats,
    },
    days: {
      label: m.emailCampaignsAudienceProductPropertyDays,
      unit: m.emailCampaignsAudienceProductUnitDays,
    },
  },
};

const propertyWording = (
  family: CampaignReservationFamily,
  property: string
): PropertyWording | undefined =>
  Object.entries(propertyWordings[family]).find(([id]) => id === property)?.[1];

/** A reservation product family as the Admin UI names it ("Meeting room"). */
export const reservationProductFamilyLabel = (
  family: CampaignReservationFamily,
  locale: Locale
) => familyLabels[family](locale);

/** A product property's Admin UI label ("Seats"), or its ID if unknown. */
export const reservationProductPropertyLabel = (
  family: CampaignReservationFamily,
  property: string,
  locale: Locale
) => propertyWording(family, property)?.label({}, { locale }) ?? property;

/**
 * A number property's unit for a count ("3 seats"), or its label when the
 * property has no unit.
 */
export const reservationProductPropertyUnit = (
  family: CampaignReservationFamily,
  property: string,
  count: number,
  locale: Locale
) =>
  propertyWording(family, property)?.unit?.({ count }, { locale }) ??
  nounInSentence(
    reservationProductPropertyLabel(family, property, locale),
    locale
  );
