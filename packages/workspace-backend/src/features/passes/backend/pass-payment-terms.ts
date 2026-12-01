import {
  type SupportedLocale as Locale,
  supportedLocales,
} from "@deskohub/i18n/locale-registry";
import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { getLegalDocumentVersion } from "@deskohub/workspace-domain/features/legal/legal-document-version";
import { supportsUnlimitedAutoRenewalTerms } from "@deskohub/workspace-domain/features/legal/unlimited-auto-renewal-terms";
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
  unlimitedAutoRenewalOffered:
    unlimitedAutoRenewalEnabled && supportsUnlimitedAutoRenewalTerms(locale),
});

/**
 * The payment-submit documents in each language, with whether those terms
 * cover automatic Unlimited renewal.
 */
export const passCheckoutTerms = (unlimitedAutoRenewalEnabled: boolean) =>
  supportedLocales.map((locale) =>
    passCheckoutTermsFor(locale, unlimitedAutoRenewalEnabled)
  );

/**
 * The published pass payment documents, read when a step first needs a
 * language's, with automatic renewal decided by the release gate `gate`
 * builds for each read.
 */
export const passPaymentTerms = (
  gate: Layer.Layer<CoworkUnlimitedAutoRenewalReleaseGate>
) =>
  Layer.succeed(PaymentSubmitDocuments, {
    forLocale: (locale) =>
      CoworkUnlimitedAutoRenewalReleaseGate.isOpen.pipe(
        Effect.provide(gate),
        Effect.map((unlimitedAutoRenewalEnabled) =>
          passCheckoutTermsFor(locale, unlimitedAutoRenewalEnabled)
        )
      ),
  });
