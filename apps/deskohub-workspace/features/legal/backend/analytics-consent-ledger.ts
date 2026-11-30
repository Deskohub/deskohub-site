import "server-only";
import { AnalyticsConsentLedger as Ledger } from "@deskohub/workspace-backend/features/legal/backend/analytics-consent-ledger";
import type { Locale } from "@/features/i18n";
import { getLegalDocumentVersion } from "@/features/legal/document-version";

export {
  type AnalyticsConsentDecisionRecord,
  type AnalyticsConsentMirrorRecord,
  AnalyticsConsentUnavailable,
  type IAnalyticsConsentLedger,
} from "@deskohub/workspace-backend/features/legal/backend/analytics-consent-ledger";

const privacyDocumentVersion = (locale: Locale) =>
  getLegalDocumentVersion(locale, "privacy-policy");

/** The ledger for the privacy document served in each locale, preview included. */
export class AnalyticsConsentLedger extends Ledger {
  static Default = Ledger.withPrivacyDocument(privacyDocumentVersion);

  static Live = Ledger.liveForPrivacyDocument(privacyDocumentVersion);
}
