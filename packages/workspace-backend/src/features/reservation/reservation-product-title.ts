import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type { WorkspaceCoworkProductTier } from "@deskohub/workspace-domain/features/checkout/product-catalog";
import type { StoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Match } from "effect";

const getTierTitle = (
  tier: WorkspaceCoworkProductTier,
  locale: SupportedLocale
) => {
  const messages = {
    "open-space": m.reservationOpenSpaceTitle,
    "reserved-desk": m.reservationReservedDeskTitle,
    basic: m.reservationTierBasicTitle,
    plus: m.reservationTierCoworkTitle,
    profi: m.reservationTierProfiTitle,
  };
  return messages[tier]({}, { locale });
};

/** The catalog name of the product a stored reservation booked. */
export const getReservationProductTitle = (
  details: StoredWorkspaceReservationDetails,
  locale: SupportedLocale
) =>
  Match.value(details).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ entryTier }) => getTierTitle(entryTier, locale),
      "meeting-room": () => m.reservationTierMeetingRoomTitle({}, { locale }),
      office: () => m.reservationOfficeProductTitle({}, { locale }),
      table: () => m.reservationTableProductTitle({}, { locale }),
    })
  );
