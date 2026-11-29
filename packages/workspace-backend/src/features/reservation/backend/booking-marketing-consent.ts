import { Context, type Effect } from "effect";
import type {
  MarketingConsentRecord,
  MarketingConsentUnavailable,
} from "../../legal/backend/marketing-consent-ledger";

export class BookingMarketingConsent extends Context.Service<
  BookingMarketingConsent,
  {
    readonly record: (
      input: MarketingConsentRecord
    ) => Effect.Effect<void, MarketingConsentUnavailable>;
  }
>()("@deskohub-workspace/reservation/BookingMarketingConsent") {}
