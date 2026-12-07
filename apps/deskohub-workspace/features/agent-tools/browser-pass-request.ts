import "server-only";

import {
  browserPassDenialResponse,
  refusedBrowserRequest,
  serveBrowserPassRequest as serveBackendBrowserPassRequest,
  withoutStoring,
} from "@deskohub/workspace-backend/features/agent-tools/web-mcp";
import { RequestBudget } from "@deskohub/workspace-backend/shared/backend/request-budget/request-budget.service";
import { Effect, Layer, Option } from "effect";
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

export { browserPassDenialResponse, withoutStoring };

/**
 * The refusal of a pass request that is not a JSON request from this exact
 * site origin, or `undefined` for one the session may serve.
 */
export const screenBrowserPassRequest = (request: Request) =>
  Option.getOrUndefined(
    refusedBrowserRequest(request, publicUrl(request.url).origin)
  );

/** Use the live browser session on pass requests from this exact site origin. */
export const serveBrowserPassRequest = <E, R>(
  request: Request,
  serve: (accountId: CustomerAccountId) => Effect.Effect<Response, E, R>
) =>
  serveBackendBrowserPassRequest(
    request,
    publicUrl(request.url).origin,
    serve
  ).pipe(Effect.provide(browserPassServices));
