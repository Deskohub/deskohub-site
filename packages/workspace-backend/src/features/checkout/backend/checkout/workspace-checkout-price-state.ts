import { supportedLocales as locales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { sealedStateClaimsSchema } from "../../../../shared/sealed-state";

export const workspaceCheckoutPriceStateSchema = Schema.Struct({
  ...sealedStateClaimsSchema.fields,
  locale: Schema.Literals(locales),
});
