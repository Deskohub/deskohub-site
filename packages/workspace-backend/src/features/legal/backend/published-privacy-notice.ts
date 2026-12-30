import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { getLegalDocumentVersion } from "@deskohub/workspace-domain/features/legal/legal-document-version";
import { supportsUnlimitedAutoRenewalTerms } from "@deskohub/workspace-domain/features/legal/unlimited-auto-renewal-terms";
import { Effect } from "effect";
import {
  CoworkUnlimitedAutoRenewalReleaseGate,
  CoworkUnlimitedAutoRenewalReleaseGateForRun,
} from "../../passes/backend/cowork-unlimited-auto-renewal-release-gate";

/**
 * The version of the privacy notice its page shows now in `locale`. The
 * notice changes with the release of automatic renewal, so a language whose
 * notice covers renewal reads that gate.
 */
export const publishedPrivacyNoticeVersion = Effect.fnUntraced(function* (
  locale: Locale
) {
  const unlimitedAutoRenewalEnabled =
    supportsUnlimitedAutoRenewalTerms(locale) &&
    (yield* CoworkUnlimitedAutoRenewalReleaseGate.isOpen.pipe(
      Effect.provide(CoworkUnlimitedAutoRenewalReleaseGateForRun)
    ));
  return getLegalDocumentVersion(locale, "privacy-policy", {
    unlimitedAutoRenewalEnabled,
  });
});
