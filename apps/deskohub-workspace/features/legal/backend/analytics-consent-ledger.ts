import "server-only";
import { AnalyticsConsentLedger as Ledger } from "@deskohub/workspace-backend/features/legal/backend/analytics-consent-ledger";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { getLegalDocumentVersion } from "@/features/legal/document-version";

export {
  type AnalyticsConsentDecisionRecord,
  type AnalyticsConsentMirrorRecord,
  AnalyticsConsentUnavailable,
  type IAnalyticsConsentLedger,
} from "@deskohub/workspace-backend/features/legal/backend/analytics-consent-ledger";

export class AnalyticsConsentLedger extends Ledger {
  static Default = Ledger.withPrivacyDocument((locale) =>
    getLegalDocumentVersion(locale, "privacy-policy")
  );

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
