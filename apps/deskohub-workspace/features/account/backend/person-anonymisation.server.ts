import "server-only";

import type { PersonAnonymisationRequest } from "@deskohub/workspace-rpc";
import { Effect, Schema } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { requestWithdrawnAccountAnonymisation } from "@/features/legal/backend/analytics-consent-preference";
import {
  AnalyticsPersonAnonymisation,
  hasInstalledPreviewWithoutPersonAnonymisation,
} from "./analytics-person-anonymisation";

/**
 * Schedules, after the website's response, the anonymisation of the PostHog
 * person of an account the backend deleted, or whose analytics consent it
 * withdrew: the backend can't run work after its response. Fails only on an
 * account ID that breaks the contract.
 */
export const anonymisePerson = Effect.fnUntraced(function* ({
  reason,
  accountId,
}: typeof PersonAnonymisationRequest.Type) {
  const account = yield* Schema.decodeEffect(customerAccountIdSchema)(
    accountId
  );
  if (hasInstalledPreviewWithoutPersonAnonymisation()) {
    return account;
  }
  yield* (
    reason === "deleted-account"
      ? Effect.flatMap(AnalyticsPersonAnonymisation, (anonymisation) =>
          anonymisation.anonymiseDeletedAccount(account)
        )
      : requestWithdrawnAccountAnonymisation(account)
  ).pipe(Effect.provide(AnalyticsPersonAnonymisation.Live));
  return account;
});
