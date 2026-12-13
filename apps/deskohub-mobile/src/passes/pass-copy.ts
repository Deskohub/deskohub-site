import type { CustomerPassTier } from "@deskohub/workspace-customer-api";
import type { PragueDate } from "../booking/selection/prague-date";
import { formatPragueDate } from "../booking/ui/prague-date-format";
import type { AppLocale } from "../i18n/app-locale";
import { m } from "../i18n/messages";

export const passTierName = (tier: CustomerPassTier, locale: AppLocale) =>
  ({
    "open-space": m.passes_open_space,
    "reserved-desk": m.passes_reserved_desk,
    "reserved-desk-workstation": m.passes_reserved_workstation,
  })[tier]({}, { locale });

export const passDate = (date: PragueDate, locale: AppLocale, year = true) =>
  formatPragueDate(date, locale, {
    day: "numeric",
    month: "short",
    ...(year && { year: "numeric" }),
  });

export const passPeriod = (
  start: PragueDate,
  end: PragueDate,
  locale: AppLocale
) =>
  m.passes_date_range(
    {
      start: passDate(start, locale, start.slice(0, 4) !== end.slice(0, 4)),
      end: passDate(end, locale),
    },
    { locale }
  );
