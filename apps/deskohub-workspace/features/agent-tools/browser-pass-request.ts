import "server-only";

import {
  type BrowserPassAccessDenied,
  requireBrowserPassCustomer,
} from "@deskohub/workspace-backend/features/agent-tools/browser-pass-preparation";
import { RequestBudget } from "@deskohub/workspace-backend/shared/backend/request-budget/request-budget.service";
import { Effect, Layer, Match } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CustomerAccountServices } from "@/features/account/backend/customer-account-services";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { AgentTrafficAfterResponse } from "@/shared/backend/agent-traffic/agent-traffic-events";
import { publicUrl } from "@/shared/deployment/public-origin";
import { AgentToolFirewallAdmission } from "./agent-tool-firewall-admission";
import { BundledAgentToolViewDocuments } from "./agent-tool-view-documents";
import { CustomerAgentToolsLive } from "./customer-agent-tools";

const browserPassServices = Layer.mergeAll(
  CustomerAgentToolsLive,
  CustomerAccountServices.pipe(
    Layer.provideMerge(CustomerAuthentication.Default)
  ),
  AgentToolFirewallAdmission,
  AgentTrafficAfterResponse,
  BundledAgentToolViewDocuments,
  RequestBudget.Live
).pipe(Layer.provideMerge(WorkspaceDatabase.Default));

/**
 * The refusal of a pass request that is not a JSON request from this exact
 * site origin, or `undefined` for one the session may serve.
 */
export const screenBrowserPassRequest = (request: Request) => {
  if (
    request.headers.get("origin") !== publicUrl(request.url).origin ||
    request.headers.has("authorization")
  ) {
    return new Response(null, { status: 403 });
  }
  if (
    request.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() !== "application/json"
  ) {
    return new Response(null, { status: 415 });
  }
  return undefined;
};

/** The empty response a denied pass request answers with. */
export const browserPassDenialResponse = (
  reason: BrowserPassAccessDenied["reason"]
) =>
  new Response(null, {
    status: Match.value(reason).pipe(
      Match.when("passes-closed", () => 404),
      Match.when("unauthorized", () => 401),
      Match.when("unavailable", () => 503),
      Match.exhaustive
    ),
  });

/** Every answer to a pass request is private to its session. */
export const withoutStoring = (response: Response) => {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
};

/** Use the live browser session on pass requests from this exact site origin. */
export const serveBrowserPassRequest = Effect.fnUntraced(
  function* <E, R>(
    request: Request,
    serve: (accountId: CustomerAccountId) => Effect.Effect<Response, E, R>
  ) {
    const refusal = screenBrowserPassRequest(request);
    if (refusal) return refusal;

    return yield* requireBrowserPassCustomer.pipe(
      Effect.matchEffect({
        onFailure: ({ reason }) =>
          Effect.succeed(browserPassDenialResponse(reason)),
        onSuccess: serve,
      })
    );
  },
  Effect.map(withoutStoring),
  Effect.provide(browserPassServices)
);
