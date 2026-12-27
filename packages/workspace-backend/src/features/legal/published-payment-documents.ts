import {
  type SupportedLocale as Locale,
  supportedLocales,
} from "@deskohub/i18n/locale-registry";
import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { getLegalDocumentVersion } from "@deskohub/workspace-domain/features/legal/legal-document-version";
import { supportsUnlimitedAutoRenewalTerms } from "@deskohub/workspace-domain/features/legal/unlimited-auto-renewal-terms";
import { Effect, Layer } from "effect";
import { PaymentSubmitDocuments } from "../checkout/backend/checkout/payment-submit-documents";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "../passes/backend/cowork-unlimited-auto-renewal-release-gate";

/**
 * The payment-submit documents in `locale` at their published versions, with
 * whether those terms cover automatic Unlimited renewal.
 */
export const getPublishedPaymentDocuments = (
  locale: Locale,
  unlimitedAutoRenewalEnabled: boolean
) => {
  const document = (key: "terms-and-conditions" | "operating-rules") => ({
    path: getLegalDocumentPath(locale, key),
    hash: getLegalDocumentVersion(locale, key, { unlimitedAutoRenewalEnabled }),
  });
  return {
    locale,
    termsAndConditions: document("terms-and-conditions"),
    operatingRules: document("operating-rules"),
    unlimitedAutoRenewalOffered:
      unlimitedAutoRenewalEnabled && supportsUnlimitedAutoRenewalTerms(locale),
  };
};

/** The published payment-submit documents in each language. */
export const listPublishedPaymentDocuments = (
  unlimitedAutoRenewalEnabled: boolean
) =>
  supportedLocales.map((locale) =>
    getPublishedPaymentDocuments(locale, unlimitedAutoRenewalEnabled)
  );

/**
 * The published payment documents, read when a step first needs a language's,
 * with automatic renewal decided by the release gate `gate` builds for each
 * read. What a payment shows, checks and records all read them here, so they
 * agree on the version.
 */
export const publishedPaymentDocuments = (
  gate: Layer.Layer<CoworkUnlimitedAutoRenewalReleaseGate>
) =>
  Layer.succeed(PaymentSubmitDocuments, {
    forLocale: (locale) =>
      CoworkUnlimitedAutoRenewalReleaseGate.isOpen.pipe(
        Effect.provide(gate),
        Effect.map((unlimitedAutoRenewalEnabled) =>
          getPublishedPaymentDocuments(locale, unlimitedAutoRenewalEnabled)
        )
      ),
  });
