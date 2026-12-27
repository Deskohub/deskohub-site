import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";

export const reservationErrorMessage = (locale: SupportedLocale) =>
  m.reservationErrorMessage({}, { locale });
