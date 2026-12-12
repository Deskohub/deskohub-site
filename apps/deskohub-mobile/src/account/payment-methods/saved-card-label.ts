import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";

export const savedCardLabel = (
  card: { readonly circuit?: string; readonly suffix?: string },
  locale: AppLocale
) => {
  if (card.suffix === undefined) {
    return m.payment_methods_card_unknown({}, { locale });
  }
  if (card.circuit === undefined) {
    return m.payment_methods_card({ suffix: card.suffix }, { locale });
  }
  return m.payment_methods_card_brand(
    { brand: card.circuit, suffix: card.suffix },
    { locale }
  );
};
