import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import type {
  AccountAccessRefused,
  AccountAgentConsent,
  AccountAgentConsentClient,
  AccountAgentConsentRequest,
} from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import { CustomerAgentClientDirectory } from "@/features/account/backend/auth/customer-agent-client-directory.service";
import { currentAdministratorAccess } from "@/features/administrators/backend/current-administrator";
import { administratorAccessLayer } from "@/features/administrators/server/administrator-access-layer.server";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { activeScopedPreviewRequest } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

/**
 * The consent page's decision reads after the initial session check: either
 * the public client and administrator grant inputs ready for outcome
 * resolution, or an authoritative refusal/unavailability from the API.
 */
type CustomerAgentConsentDecision =
  | {
      readonly status: "ready";
      readonly client: AccountAgentConsentClient | undefined | "unavailable";
      readonly administrator: boolean | "unavailable";
    }
  | { readonly status: "signed-out" }
  | { readonly status: "deletion-pending" }
  | { readonly status: "unavailable" };

const toConsentClient = (
  client: AccountAgentConsent["client"]
): AccountAgentConsentClient | undefined | "unavailable" => {
  switch (client.status) {
    case "found":
      return client.client;
    case "unknown":
      return undefined;
    case "unavailable":
      return "unavailable";
  }
};

/**
 * Whether the signed-in account holds the administrator grant now, read only
 * when the assistant asks for administration.
 */
const readLocalAdministrator = (requested: boolean) =>
  requested
    ? currentAdministratorAccess.pipe(
        Effect.map(({ kind }) => kind === "administrator"),
        Effect.provide(administratorAccessLayer),
        runWorkspaceEffectOrElse("account.agent-consent.administrator", {
          boundary: "page",
          failureCode: "customer_agent_administrator_unavailable",
          orElse: () => "unavailable" as const,
        })
      )
    : Promise.resolve(false);

/** The agent's client the request names, read for the signed-in customer. */
const readLocalConsentClient = (clientId: string) =>
  Effect.flatMap(CustomerAgentClientDirectory, (directory) =>
    directory.find(clientId)
  ).pipe(
    Effect.provide(CustomerAgentClientDirectory.Default),
    Effect.map((found): AccountAgentConsentClient | undefined =>
      Option.match(found, {
        onNone: () => undefined,
        onSome: ({ name, host }) => ({
          name,
          ...(host !== undefined && { host }),
        }),
      })
    ),
    runWorkspaceEffectOrElse("account.agent-consent.client", {
      boundary: "page",
      failureCode: "customer_agent_client_unavailable",
      orElse: () => "unavailable" as const,
    })
  );

const readPreviewConsent = Effect.fnUntraced(function* (
  request: AccountAgentConsentRequest
) {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped === undefined) {
    return undefined;
  }
  // The customer caller forwards only the session cookie; without one there
  // is no signed-in account to read consent decisions for.
  const caller = RequestCaller.customer(
    yield* currentRequestHeaders,
    baseLocale
  );
  if (caller.cookie === undefined) {
    return { status: "signed-out" } as const;
  }
  const answer = yield* withWorkspaceRpcClient(
    caller,
    scoped.binding,
    (client) => client.accountAgentConsent(request),
    "protected-reservation"
  );
  return {
    status: "ready",
    client: toConsentClient(answer.client),
    administrator: answer.administrator,
  } as const;
});

const readPreviewConsentDecision = (request: AccountAgentConsentRequest) =>
  readPreviewConsent(request).pipe(
    Effect.catchTag(
      "AccountAccessRefused",
      (
        error
      ): Effect.Effect<CustomerAgentConsentDecision, AccountAccessRefused> => {
        if (
          error.reason === "unauthenticated" ||
          error.reason === "unverified-email"
        ) {
          return Effect.succeed({ status: "signed-out" });
        }
        if (
          error.reason === "link-required" &&
          error.linkReason === "deletion-requested"
        ) {
          return Effect.succeed({ status: "deletion-pending" });
        }
        return Effect.fail(error);
      }
    ),
    runWorkspaceEffectOrElse("account.agent-consent.decision", {
      boundary: "page",
      failureCode: "customer_agent_consent_unavailable",
      orElse: (): CustomerAgentConsentDecision => ({ status: "unavailable" }),
    })
  );

/**
 * Reads the consent page's public client and (when requested) administrator
 * grant. Inside an installed preview request scope, both reads go to that
 * deployment's paired API and never fall back locally.
 */
export const readCustomerAgentConsentDecision = async (
  request: AccountAgentConsentRequest
): Promise<CustomerAgentConsentDecision> => {
  const previewDecision = await readPreviewConsentDecision(request);
  if (previewDecision !== undefined) {
    return previewDecision;
  }
  const [client, administrator] = await Promise.all([
    readLocalConsentClient(request.clientId),
    readLocalAdministrator(request.administration),
  ]);
  return { status: "ready", client, administrator };
};
