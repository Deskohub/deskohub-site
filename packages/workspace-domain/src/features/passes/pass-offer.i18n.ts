import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { formatMoney } from "../../shared/money/money";
import { entryPackCoffeePrice } from "./entry-pack-discovery";
import type { PassTier } from "./pass-offer";

const tierNames = {
  "open-space": m.passTierOpenSpace,
  "reserved-desk": m.passTierReservedDesk,
  "reserved-desk-workstation": m.passTierWorkstation,
};

export const getPassTierName = (tier: PassTier, locale: Locale) =>
  tierNames[tier]({}, { locale });

/** What coffee costs on a day booked with an Entry pack. */
export const getEntryPackCoffeeCopy = (tier: PassTier, locale: Locale) =>
  tier === "open-space"
    ? m.entryPackDiscoveryCoffee(
        { price: formatMoney(entryPackCoffeePrice, locale) },
        { locale }
      )
    : m.reservationReservedDeskPerkCoffee({}, { locale });

export const formatPassDate = (date: string, locale: Locale) =>
  Temporal.PlainDate.from(date).toLocaleString(locale, { dateStyle: "medium" });
