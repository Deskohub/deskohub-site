import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import { connection } from "next/server";
import { cache } from "react";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { activeScopedPreviewRequest } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

/**
 * How long a page load waits for the installed preview API's sign-in check
 * before treating the visitor as signed out.
 */
const customerSessionDeadline = "3 seconds";

const readCustomerSignedIn = Effect.gen(function* () {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped === undefined) {
    return yield* Effect.flatMap(
      CustomerAuthentication,
      (authentication) => authentication.currentUser
    ).pipe(
      Effect.map((session) => session !== null),
      Effect.orElseSucceed(() => false),
      Effect.provide(CustomerAuthentication.Default)
    );
  }
  // The customer caller forwards only the session cookie; without one there
  // is no account to ask about.
  const caller = RequestCaller.customer(
    yield* currentRequestHeaders,
    baseLocale
  );
  if (caller.cookie === undefined) return false;
  return yield* withWorkspaceRpcClient(
    caller,
    scoped.binding,
    (client) => client.accountIsSignedIn(),
    "protected-reservation",
    customerSessionDeadline
  );
}).pipe(
  // The local read logs and recovers its own failures; this covers an
  // inactive installed scope, request headers, and the installed API call,
  // including its deadline.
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
 * visitors resolve to no session, and any authentication failure also reads as
 * signed out; account pages and Server Actions still re-check the
 * authoritative session themselves. Inside an installed preview request scope,
 * the check asks that deployment's API instead of the website's own session
 * authority and never falls back locally. Memoized per request so the header,
 * install bar, and account layout share one session read.
 */
export const isCustomerSignedIn = cache(async (): Promise<boolean> => {
  await connection();

  return runWorkspaceEffect("customer.session.signed-in", {
    boundary: "page",
  })(readCustomerSignedIn);
});
