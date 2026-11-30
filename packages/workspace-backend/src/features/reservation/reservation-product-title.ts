import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import csCZ from "@deskohub/i18n/messages/reservations/cs-CZ.json" with {
  type: "json",
};
import deDE from "@deskohub/i18n/messages/reservations/de-DE.json" with {
  type: "json",
};
import enUS from "@deskohub/i18n/messages/reservations/en-US.json" with {
  type: "json",
};
import hiIN from "@deskohub/i18n/messages/reservations/hi-IN.json" with {
  type: "json",
};
import skSK from "@deskohub/i18n/messages/reservations/sk-SK.json" with {
  type: "json",
};
import ukUA from "@deskohub/i18n/messages/reservations/uk-UA.json" with {
  type: "json",
};
import viVN from "@deskohub/i18n/messages/reservations/vi-VN.json" with {
  type: "json",
};
import type { WorkspaceCoworkProductTier } from "@deskohub/workspace-domain/features/checkout/product-catalog";
import type { StoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Match } from "effect";

const catalog = {
  "cs-CZ": csCZ,
  "de-DE": deDE,
  "en-US": enUS,
  "hi-IN": hiIN,
  "sk-SK": skSK,
  "uk-UA": ukUA,
  "vi-VN": viVN,
};

const getTierTitle = (
  tier: WorkspaceCoworkProductTier,
  locale: SupportedLocale
) => {
  const messages = catalog[locale];
  return {
    "open-space": messages.reservationOpenSpaceTitle,
    "reserved-desk": messages.reservationReservedDeskTitle,
    basic: messages.reservationTierBasicTitle,
    plus: messages.reservationTierCoworkTitle,
    profi: messages.reservationTierProfiTitle,
  }[tier];
};

/** The catalog name of the product a stored reservation booked. */
export const getReservationProductTitle = (
  details: StoredWorkspaceReservationDetails,
  locale: SupportedLocale
) =>
  Match.value(details).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ entryTier }) => getTierTitle(entryTier, locale),
      "meeting-room": () => catalog[locale].reservationTierMeetingRoomTitle,
      office: () => catalog[locale].reservationOfficeProductTitle,
      table: () => catalog[locale].reservationTableProductTitle,
    })
  );
