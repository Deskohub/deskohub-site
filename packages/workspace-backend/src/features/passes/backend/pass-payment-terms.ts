import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { locales } from "@deskohub/i18n/paraglide/runtime";
import { getLegalDocumentVersion } from "@deskohub/workspace-domain/features/legal/document-version";
import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { offersUnlimitedAutoRenewal } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import { Effect, Layer } from "effect";
import { PaymentSubmitDocuments } from "../../checkout/backend/checkout/payment-submit-documents";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "./cowork-unlimited-auto-renewal-release-gate";

const document = (
  locale: Locale,
  key: "terms-and-conditions" | "operating-rules",
  unlimitedAutoRenewalEnabled: boolean
) => ({
  path: getLegalDocumentPath(locale, key),
  hash: getLegalDocumentVersion(locale, key, { unlimitedAutoRenewalEnabled }),
});

/** The payment-submit documents in `locale` at their published versions. */
const passCheckoutTermsFor = (
  locale: Locale,
  unlimitedAutoRenewalEnabled: boolean
) => ({
  locale,
  termsAndConditions: document(
    locale,
    "terms-and-conditions",
    unlimitedAutoRenewalEnabled
  ),
  operatingRules: document(
    locale,
    "operating-rules",
    unlimitedAutoRenewalEnabled
  ),
  unlimitedAutoRenewalOffered: offersUnlimitedAutoRenewal(
    locale,
    unlimitedAutoRenewalEnabled
  ),
});

/**
 * The payment-submit documents in each language, with whether those terms
 * cover automatic Unlimited renewal.
 */
export const passCheckoutTerms = (unlimitedAutoRenewalEnabled: boolean) =>
  locales.map((locale) =>
    passCheckoutTermsFor(locale, unlimitedAutoRenewalEnabled)
  );

/**
 * The published documents, read when a step first needs a language's,
 * covering automatic renewal as the given gate decides.
 */
export const passPaymentTerms = <E, R>(
  autoRenewal: Layer.Layer<CoworkUnlimitedAutoRenewalReleaseGate, E, R>
) =>
  Layer.effect(
    PaymentSubmitDocuments,
    Effect.map(Effect.context<R>(), (context) => ({
      forLocale: (locale: Locale) =>
        CoworkUnlimitedAutoRenewalReleaseGate.isOpen.pipe(
          Effect.provide(autoRenewal),
          Effect.provideContext(context),
          Effect.orDie,
          Effect.map((enabled) => passCheckoutTermsFor(locale, enabled))
        ),
    }))
  );
