import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import { connection } from "next/server";
import { cache } from "react";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { callWorkspaceBackend } from "@/shared/rpc/workspace-backend-call.server";
import { RequestCaller } from "@/shared/rpc/workspace-rpc-client.server";

/**
 * How long a page load waits for the backend's sign-in check before treating
 * the visitor as signed out.
 */
const customerSessionDeadline = "3 seconds";

const readCustomerSignedIn = Effect.gen(function* () {
  // The customer caller forwards only the session cookie; without one there
  // is no account to ask about.
  const caller = RequestCaller.customer(
    yield* currentRequestHeaders,
    baseLocale
  );
  if (caller.cookie === undefined) return false;
  return yield* callWorkspaceBackend(
    caller,
    customerSessionDeadline,
    (client) => client.accountIsSignedIn()
  );
}).pipe(
  Effect.tapError(() =>
    Effect.logWarning(
      "The customer sign-in state could not be read; treating visitor as signed out.",
      { code: "account.session.signed-in.read" }
    )
  ),
  Effect.orElseSucceed(() => false)
);

/**
 * Whether the current request carries a usable customer session. Anonymous
 * visitors resolve to no session without asking the backend, and any failure
 * also reads as signed out; account pages and Server Actions still re-check
 * the authoritative session themselves. Memoized per request so the header,
 * install bar, and account layout share one backend call.
 */
export const isCustomerSignedIn = cache(async (): Promise<boolean> => {
  await connection();

  return runWorkspaceEffect("customer.session.signed-in", {
    boundary: "page",
  })(readCustomerSignedIn);
});
