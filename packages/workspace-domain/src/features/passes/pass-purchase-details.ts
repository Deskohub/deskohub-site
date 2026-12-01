import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import { Schema } from "effect";

/** Who is buying a pass, as far as the signed-in account tells. */
export type PassPurchaseBuyer =
  | { readonly kind: "signed-out" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "profile-required"; readonly email: string }
  | { readonly kind: "linked"; readonly name: string; readonly email: string };

export const unlimitedGiftRecipientNameMaxLength = 100;

export const unlimitedGiftRecipientNameSchema = (locale: Locale) =>
  Schema.Trim.check(
    Schema.isNonEmpty({
      message: m.unlimitedPassRecipientNameRequired({}, { locale }),
    }),
    Schema.isMaxLength(unlimitedGiftRecipientNameMaxLength, {
      message: m.contactValidationNameMaximum(
        { max: unlimitedGiftRecipientNameMaxLength },
        { locale }
      ),
    })
  );
