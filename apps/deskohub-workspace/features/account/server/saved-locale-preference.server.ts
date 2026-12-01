import "server-only";

import { findSavedLocalePreference } from "@deskohub/workspace-backend/features/account/backend/saved-locale-preference";
import { Effect } from "effect";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";

/**
 * The signed-in customer's saved locale preference, wired to the production
 * session read. The session read takes the request headers the caller
 * provides as `CurrentWorkspaceRequestHeaders`.
 */
export const savedLocalePreference = findSavedLocalePreference.pipe(
  Effect.provide(CustomerAuthentication.Default)
);
