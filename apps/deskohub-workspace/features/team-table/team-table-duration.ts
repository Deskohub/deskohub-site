import { formatHoursAndMinutes } from "@deskohub/i18n/duration";
import { type Locale, m } from "@/features/i18n";

/** A Team Table booking length in hours, with minutes only for a remainder. */
export const formatTeamTableDuration = (minutes: number, locale: Locale) =>
  formatHoursAndMinutes(minutes, {
    hours: (count) => m.reservationTableDurationHours({ count }, { locale }),
    minutes: (count) =>
      m.reservationTableDurationMinutes({ count }, { locale }),
  });
