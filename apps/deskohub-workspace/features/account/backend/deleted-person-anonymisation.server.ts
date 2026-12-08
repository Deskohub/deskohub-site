import "server-only";

import { Effect, Schema } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { AnalyticsPersonAnonymisation } from "./analytics-person-anonymisation";

/**
 * Schedules, after the website's response, the anonymisation of the PostHog
 * person of an account the backend deleted: the backend can't run work after
 * its response. Fails only on an account ID that breaks the contract.
 */
export const anonymiseDeletedPerson = Effect.fnUntraced(function* ({
  accountId,
}: {
  readonly accountId: string;
}) {
  const deleted = yield* Schema.decodeEffect(customerAccountIdSchema)(
    accountId
  );
  yield* Effect.flatMap(AnalyticsPersonAnonymisation, (anonymisation) =>
    anonymisation.anonymiseDeletedAccount(deleted)
  ).pipe(Effect.provide(AnalyticsPersonAnonymisation.Live));
  return deleted;
});
