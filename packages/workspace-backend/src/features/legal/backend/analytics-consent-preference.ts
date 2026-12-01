import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { Effect, Option } from "effect";
import { catchRecoverableCause } from "../../../shared/recoverable-cause";
import { AnalyticsPersonAnonymisation } from "../../account/backend/analytics-person-anonymisation";
import { recordAnalyticsPreference } from "./analytics-consent-decisions";

export { readAnalyticsPreference } from "./analytics-consent-decisions";

/**
 * Requests the anonymisation of the PostHog person of an account that just
 * withdrew its analytics consent; that request never fails the save.
 */
export const requestWithdrawnAccountAnonymisation = Effect.fnUntraced(
  function* (accountId: CustomerAccountId) {
    const anonymisation = yield* AnalyticsPersonAnonymisation;
    yield* anonymisation.anonymiseWithdrawnAccount(accountId).pipe(
      catchRecoverableCause(() =>
        Effect.logWarning(
          "PostHog person anonymisation could not be requested"
        ).pipe(
          Effect.annotateLogs({
            code: "posthog_person_anonymisation_request_failed",
          })
        )
      )
    );
  }
);

/**
 * Records the signed-in account's analytics preference as its decision now,
 * from account preferences, and returns the account it was recorded for with
 * the instant the ledger stored, which the device's consent cookie takes
 * while that account is still the one signed in on the device. A withdrawal also requests the
 * anonymisation of the account's PostHog person; that request never fails
 * the save. None for a signed-out request or an account being deleted,
 * which records nothing.
 */
export const saveAnalyticsPreference = Effect.fnUntraced(function* (input: {
  readonly granted: boolean;
  readonly locale: Locale;
}) {
  const recorded = yield* recordAnalyticsPreference(input);
  if (Option.isSome(recorded) && !input.granted) {
    yield* requestWithdrawnAccountAnonymisation(recorded.value.accountId);
  }
  return recorded;
});
