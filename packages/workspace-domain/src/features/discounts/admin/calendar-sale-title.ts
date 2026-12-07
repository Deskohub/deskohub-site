import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";

/**
 * The English title of a Calendar event without a summary. The
 * administration API returns it as is; screens localize it.
 */
export const untitledCalendarEventTitle = "Untitled event";

export const formatCalendarSaleTitle = (title: string, locale: Locale) =>
  title === untitledCalendarEventTitle
    ? m.discountsCalendarUntitledEvent({}, { locale })
    : title;
