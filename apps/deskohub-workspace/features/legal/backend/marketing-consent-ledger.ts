import "server-only";

export {
  type MarketingConsentRecord,
  MarketingConsentUnavailable,
  marketingConsentState,
} from "@deskohub/workspace-backend/features/legal/backend/marketing-consent-ledger";
export {
  type IPublishedMarketingConsentLedger as IMarketingConsentLedger,
  PublishedMarketingConsentLedger as MarketingConsentLedger,
} from "@deskohub/workspace-backend/features/legal/backend/published-marketing-consent-ledger";
