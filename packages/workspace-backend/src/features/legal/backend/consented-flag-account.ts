import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { getPostHogAccountDistinctId } from "@deskohub/workspace-domain/features/account/posthog-account-distinct-id";
import { Effect, Option } from "effect";
import { AnalyticsConsentLedger } from "./analytics-consent-ledger";

/**
 * The identity release switches are evaluated for when an account's consent
 * ledger grants analytics; none otherwise. A device's own consent can't undo
 * a withdrawal the account recorded elsewhere.
 */
export const consentedFlagAccount = (accountId: CustomerAccountId) =>
  AnalyticsConsentLedger.pipe(
    Effect.flatMap((ledger) => ledger.currentDecision(accountId)),
    Effect.map((decision) =>
      Option.exists(decision, (current) => current.decision === "grant")
        ? getPostHogAccountDistinctId(accountId)
        : undefined
    )
  );
