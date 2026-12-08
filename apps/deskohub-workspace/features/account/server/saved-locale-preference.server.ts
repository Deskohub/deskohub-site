import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { findSavedLocalePreference } from "@deskohub/workspace-backend/features/account/backend/saved-locale-preference";
import { Effect } from "effect";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { withBackendDeadline } from "@/shared/rpc/backend-deadline.server";
import { accountBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

/**
 * How long a page load or Server Action waits for the backend's read before
 * the guest locale chain serves it.
 */
const savedLocalePreferenceDeadline = "3 seconds";

/**
 * The signed-in customer's saved locale preference, read where
 * `WORKSPACE_ACCOUNT_TRANSPORT` places it: here through the production
 * session read, or on the Workspace backend from the forwarded session
 * cookie. Guests, unverified emails, and failed reads have none; a pending
 * deletion keeps it. The session read takes the request headers the caller
 * provides as `CurrentWorkspaceRequestHeaders`.
 */
export const savedLocalePreference = Effect.gen(function* () {
  const { transport, preview } = yield* accountBackend;
  if (transport === "local") {
    return yield* findSavedLocalePreference.pipe(
      Effect.provide(CustomerAuthentication.Default)
    );
  }
  // The customer caller forwards only the session cookie; without one there
  // is no account to ask about.
  const caller = RequestCaller.customer(
    yield* currentRequestHeaders,
    baseLocale
  );
  if (caller.cookie === undefined) return undefined;
  const preference = yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) => client.accountSavedLocalePreference(),
    "protected-reservation"
  ).pipe(withBackendDeadline(preview, savedLocalePreferenceDeadline));
  return preference ?? undefined;
}).pipe(
  // The local read logs and recovers its own failures; this covers the
  // transport setting and the backend call, including its deadline.
  Effect.tapError(() =>
    Effect.logWarning(
      "The saved language preference could not be read; using the guest locale chain.",
      { code: "account.locale-preference.read" }
    )
  ),
  Effect.orElseSucceed(() => undefined)
);
