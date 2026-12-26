import "server-only";

import { Effect, Option } from "effect";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import type { Locale } from "@/features/i18n";
import { readAccountAnalyticsPreference } from "./legal-transport.server";

/**
 * The signed-in account with the analytics preference it holds; none for a
 * signed-out request or an account being deleted. Records nothing.
 */
export const readSignedInAnalyticsPreference = Effect.fn(
  "AnalyticsConsent.readSignedInPreference"
)(function* (locale: Locale) {
  const authentication = yield* CustomerAuthentication;
  const session = yield* authentication.currentUser;
  if (!session || session.deletionRequested) return Option.none();
  const preference = yield* readAccountAnalyticsPreference(locale);
  return preference.status === "available"
    ? Option.some({
        accountId: session.accountId,
        granted: preference.granted,
      })
    : Option.none();
}, Effect.provide(CustomerAuthentication.Default));
