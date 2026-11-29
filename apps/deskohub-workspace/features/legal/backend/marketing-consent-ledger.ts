import "server-only";

import {
  type IPublishedMarketingConsentLedger,
  PublishedMarketingConsentLedger,
} from "@deskohub/workspace-backend/features/legal/backend/published-marketing-consent-ledger";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { getLegalDocumentVersion } from "../document-version";

export {
  type CustomerMarketingConsent,
  type MarketingConsentRecord,
  MarketingConsentUnavailable,
  marketingConsentState,
} from "@deskohub/workspace-backend/features/legal/backend/marketing-consent-ledger";

export type IMarketingConsentLedger = IPublishedMarketingConsentLedger;

export class MarketingConsentLedger extends PublishedMarketingConsentLedger {
  static Default = PublishedMarketingConsentLedger.forDocument((locale) =>
    getLegalDocumentVersion(locale, "marketing-communications")
  );

  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
