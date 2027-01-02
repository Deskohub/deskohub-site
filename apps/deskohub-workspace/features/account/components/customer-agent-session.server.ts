import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import { Effect } from "effect";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { activeScopedPreviewRequest } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

/**
 * Where the customer stands for connecting an AI assistant. A deletion-pending
 * account can't continue: the assistant's tokens would never authorize.
 */
export type CustomerAgentSessionState =
  | "signed-out"
  | "signed-in"
  | "deletion-pending"
  | "unavailable";

/**
 * How long the assistant connect or consent page waits for the installed
 * preview API's session check before treating it as unavailable.
 */
const customerAgentSessionDeadline = "3 seconds";

const readLocalCustomerAgentSession = Effect.flatMap(
  CustomerAuthentication,
  (authentication) => authentication.currentUser
).pipe(
  Effect.map((session): CustomerAgentSessionState => {
    if (!session) return "signed-out";
    return session.deletionRequested ? "deletion-pending" : "signed-in";
  }),
  Effect.catchTag("CustomerAccountAccessError", (error) =>
    error.reason === "unauthenticated" || error.reason === "unverified-email"
      ? Effect.succeed<CustomerAgentSessionState>("signed-out")
      : Effect.fail(error)
  ),
  Effect.provide(CustomerAuthentication.Default)
);

const readAgentSession = Effect.gen(function* () {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped === undefined) {
    return yield* readLocalCustomerAgentSession;
  }
  // The customer caller forwards only the session cookie; without one there
  // is no account to ask about.
  const caller = RequestCaller.customer(
    yield* currentRequestHeaders,
    baseLocale
  );
  if (caller.cookie === undefined) return "signed-out" as const;
  return yield* withWorkspaceRpcClient(
    caller,
    scoped.binding,
    (client) => client.accountAgentSession(),
    "protected-reservation",
    customerAgentSessionDeadline
  );
});

/**
 * Re-reads the authoritative session for the AI assistant connect and consent
 * steps. A session that can't stand for a verified account counts as signed
 * out, so signing in again fixes it; any failed read is `unavailable`. Inside
 * an installed preview request scope, the check asks that deployment's API
 * instead of the website's own session authority and never falls back locally.
 */
export const readCustomerAgentSession = (operation: string) =>
  readAgentSession.pipe(
    runWorkspaceEffectOrElse(operation, {
      boundary: "page",
      failureCode: "customer_agent_session_unavailable",
      orElse: (): CustomerAgentSessionState => "unavailable",
    })
  );
