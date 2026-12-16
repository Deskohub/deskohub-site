import "server-only";

import { defaultLocale } from "@deskohub/i18n/locale-routing";
import { getPostHogAccountDistinctId } from "@deskohub/workspace-domain/features/account/posthog-account-distinct-id";
import { Effect } from "effect";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { readAccountAnalyticsPreference } from "@/features/legal/backend/legal-transport.server";

/** A device grant cannot undo a withdrawal recorded on another device. */
export const websiteFlagAccount = Effect.gen(function* () {
  const authentication = yield* CustomerAuthentication;
  const session = yield* authentication.currentUser;
  if (!session || session.deletionRequested) return undefined;
  const preference = yield* readAccountAnalyticsPreference(
    session.localePreference ?? defaultLocale
  );
  return preference.status === "available" && preference.granted
    ? getPostHogAccountDistinctId(session.accountId)
    : undefined;
}).pipe(
  Effect.provide(CustomerAuthentication.Default),
  Effect.orElseSucceed(() => undefined)
);
