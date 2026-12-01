import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { formatCount } from "../../../shared/utils/number";

/** A use limit or remaining count, where no limit reads "Unlimited". */
export const formatDiscountUsageLimit = (
  limit: number | null,
  locale: Locale
) =>
  limit === null
    ? m.discountsUnlimited({}, { locale })
    : formatCount(limit, locale);
