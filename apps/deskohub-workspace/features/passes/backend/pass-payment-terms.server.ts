import "server-only";

import { PaymentSubmitDocuments } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-submit-documents";
import { getLegalDocumentPath } from "@deskohub/workspace-domain/features/legal/legal-document-path";
import { Effect, Layer } from "effect";
import { type Locale, locales } from "@/features/i18n";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
import { offersUnlimitedAutoRenewal } from "../unlimited-auto-renewal";
import {
  CoworkUnlimitedAutoRenewalReleaseGate,
  CoworkUnlimitedAutoRenewalReleaseGateForRun,
} from "./cowork-unlimited-auto-renewal-release-gate";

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
 * cover automatic Unlimited renewal. The legal content renders here, so the
 * backend takes them from this list.
 */
export const passCheckoutTerms = (unlimitedAutoRenewalEnabled: boolean) =>
  locales.map((locale) =>
    passCheckoutTermsFor(locale, unlimitedAutoRenewalEnabled)
  );

/** The published documents, read when a step first needs a language's. */
export const PassPaymentTermsLive = Layer.succeed(PaymentSubmitDocuments, {
  forLocale: (locale) =>
    CoworkUnlimitedAutoRenewalReleaseGate.isOpen.pipe(
      Effect.provide(CoworkUnlimitedAutoRenewalReleaseGateForRun),
      Effect.map((unlimitedAutoRenewalEnabled) =>
        passCheckoutTermsFor(locale, unlimitedAutoRenewalEnabled)
      )
    ),
});
