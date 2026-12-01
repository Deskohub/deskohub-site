import "server-only";

import { prepareBrowserPassQuote } from "@deskohub/workspace-backend/features/agent-tools/browser-pass-preparation";
import {
  AgentToolError,
  toAgentToolErrorResult,
} from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { getRequestedAgentToolLocale } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-locale";
import { Effect, Schema } from "effect";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { OvernightStayReleaseGate } from "@/features/reservation/backend/overnight-stay-release-gate";
import { TeamTableReleaseGate } from "@/features/team-table/backend/team-table-release-gate";
import { webMcpBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { AgentToolAdmission } from "./agent-tool-admission.service";
import {
  browserPassDenialResponse,
  screenBrowserPassRequest,
  serveBrowserPassRequest,
  withoutStoring,
} from "./browser-pass-request";
import { CustomerAgentToolsLive } from "./customer-agent-tools";

/** The form's JSON body, or `null` when it is unreadable. */
const readFormInput = (request: Request) =>
  Effect.tryPromise({
    try: () => request.json(),
    catch: () => AgentToolError.invalidInput(),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.orElseSucceed(() => null)
  );

/** The firewall rule admits each call before the account pays for it. */
const admitCall = (request: Request) =>
  AgentToolAdmission.pipe(
    Effect.flatMap((admission) => admission.isCallAllowed(request.headers)),
    Effect.mapError(AgentToolError.unavailableService),
    Effect.filterOrFail(Boolean, AgentToolError.rateLimited),
    Effect.asVoid
  );

const refusalResponse = (error: AgentToolError, input: Schema.Json) =>
  Response.json(
    toAgentToolErrorResult(error.details, getRequestedAgentToolLocale(input))
  );

const prepareLocally = (request: Request) =>
  serveBrowserPassRequest(request, (accountId) =>
    readFormInput(request).pipe(
      Effect.flatMap((input) =>
        admitCall(request).pipe(
          Effect.andThen(prepareBrowserPassQuote(input, accountId)),
          Effect.map(({ _tag, ...body }) => Response.json(body)),
          Effect.catchTag("AgentToolError", (error) =>
            Effect.succeed(refusalResponse(error, input))
          )
        )
      )
    )
  );

/** The frontend decides each release gate, as checkout does. */
const releaseDecisions = Effect.all({
  coworkPasses: CoworkPassesReleaseGate.isOpen,
  office: OfficeReleaseGate.isOpen,
  teamTable: TeamTableReleaseGate.isOpen,
  overnight: OvernightStayReleaseGate.isOpen,
}).pipe(Effect.provide(CustomerAgentToolsLive));

const prepareRemotely = Effect.fnUntraced(function* (
  request: Request,
  preview: Effect.Success<typeof webMcpBackend>["preview"]
) {
  const refusal = screenBrowserPassRequest(request);
  if (refusal) return refusal;

  const input = yield* readFormInput(request);
  const admitted = yield* admitCall(request).pipe(
    Effect.as(true),
    Effect.catchTag("AgentToolError", (error) =>
      Effect.succeed(refusalResponse(error, input))
    ),
    Effect.provide(AgentToolAdmission.Default)
  );
  if (admitted !== true) return admitted;

  const release = yield* releaseDecisions;
  return yield* withWorkspaceRpcClient(
    RequestCaller.customer(request.headers, getRequestedAgentToolLocale(input)),
    preview,
    (client) => client.webMcpPrepareQuote({ input, release })
  ).pipe(
    Effect.map(({ _tag, ...body }) => Response.json(body)),
    Effect.catchTags({
      WebMcpPassesClosed: () =>
        Effect.succeed(browserPassDenialResponse("passes-closed")),
      WebMcpCustomerUnauthorized: () =>
        Effect.succeed(browserPassDenialResponse("unauthorized")),
      WebMcpUnavailable: () =>
        Effect.succeed(browserPassDenialResponse("unavailable")),
    })
  );
});

/**
 * Prepares the mounted WebMCP form's funded quote in this deployment or on
 * the Workspace backend. The site origin, content type, and firewall
 * admission stay at the edge either way.
 */
export const prepareBrowserPassQuoteWithTransport = Effect.fnUntraced(
  function* (request: Request) {
    const { transport, preview } = yield* webMcpBackend;
    if (transport === "local") return yield* prepareLocally(request);
    return withoutStoring(yield* prepareRemotely(request, preview));
  }
);
