import { readMcpRequest } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-mcp-messages";
import { Effect, Layer, Option, Predicate } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { AgentTrafficEvents } from "../../shared/backend/agent-traffic/agent-traffic-events";
import { WorkspaceServerAnalyticsLayer } from "../../shared/backend/analytics/workspace-server-analytics";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import { withWorkspaceRequestContext } from "../../shared/backend/workspace-request-context";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { ContainerAuthGateway } from "../account/auth/container-auth";
import {
  CustomerAgentAuthorization,
  CustomerAgentTokenAuthority,
} from "../account/backend/auth/customer-agent-authorization.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import {
  CustomerReservationHistoryService,
  ReviewSandboxHistory,
} from "../account/backend/customer-reservation-history.service";
import { ReservationAuthorDirectory } from "../account/backend/reservation-author-directory.service";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { InvoicePreviews } from "../accounting/admin/invoice-previews.service";
import { AdministrationAgentAccess } from "../administration-agent-tools/administration-agent-access";
import { AdministrationAgentDocuments } from "../administration-agent-tools/administration-agent-documents";
import {
  AdministrationApiClient,
  AdministrationApiTransport,
} from "../administration-agent-tools/administration-api-client";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { AdministratorAgentAuthorization } from "../administrators/backend/administrator-agent-authorization.service";
import { CustomerBookingContainerServices } from "../customer-api/customer-booking-container-layers";
import { CustomerPassContainerLayers } from "../customer-api/customer-pass-container-layers";
import { ContainerCheckoutStatusService } from "../customer-api/customer-reservation-container-layers";
import { CustomerPasses } from "../passes/backend/customer-passes.service";
import { RememberedReferral } from "../referrals/remembered-referral.service";
import { ReservationRecords } from "../reservation/backend/reservation-records";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { ReviewSandbox } from "../review-accounts/backend/review-sandbox.service";
import { AgentToolAdmission } from "./agent-tool-admission.service";
import { AgentToolLegacyRequests } from "./agent-tool-mcp-handler";
import type { AgentToolViewDocuments } from "./agent-tool-view";
import { AgentToolsGateway } from "./agent-tools-gateway";
import { answerAgentToolsMcp } from "./agent-tools-mcp";

/**
 * The Workspace API does not serve the administration API yet, so an
 * administrator's agent is listed its tools and each call answers that the
 * service is unavailable.
 */
const administrationApiUnavailable = Layer.succeed(
  AdministrationApiTransport,
  async () => new Response(null, { status: 503 })
);

const signedOut = Layer.succeed(CustomerAuthentication, {
  currentUser: Effect.succeed(null),
});

/**
 * Refuses a request the MCP server would answer with a stream that stays
 * open, such as `subscriptions/listen`: the EdgeGateway buffers each
 * response, so such a request would hold its exchange open until the client
 * gives up.
 */
export const rejectEventStreams = (request: Request) =>
  readMcpRequest(request).pipe(
    Effect.map(({ messages }) =>
      Option.map(
        Option.fromNullishOr(
          messages.find(
            (message) =>
              Predicate.hasProperty(message, "method") &&
              message.method === "subscriptions/listen"
          )
        ),
        (message) =>
          Response.json(
            {
              jsonrpc: "2.0",
              id: Predicate.hasProperty(message, "id") ? message.id : null,
              error: {
                code: -32601,
                message: "Method not found: subscriptions/listen",
              },
            },
            { status: 404, headers: { "cache-control": "no-store" } }
          )
      )
    )
  );

/**
 * Serves the customer MCP server in the Workspace API behind the
 * EdgeGateway, once Better Auth is configured; otherwise the surface answers
 * 503. Its services and every provider they reach build for each request,
 * so the API starts without provider configuration.
 *
 * The EdgeGateway's Vercel route checks the per-IP tool-call limit before it
 * forwards a `tools/call`, so the container admits every call it receives.
 * The gateway buffers finite exchanges, including 2025-era MCP replies
 * whose event streams close after one message. The container refuses
 * `subscriptions/listen` streams.
 */
export const AgentToolsGatewayContainer = Layer.effect(
  AgentToolsGateway,
  Effect.gen(function* () {
    const auth = yield* ContainerAuthGateway;
    const authority = yield* Effect.serviceOption(CustomerAgentTokenAuthority);
    if (auth === null || Option.isNone(authority)) return null;
    const shared = Layer.succeedContext(
      yield* Effect.context<
        | WorkspaceDatabase
        | WorkspaceDatabaseAdvisoryLock
        | ReviewAccounts
        | AgentToolViewDocuments
      >()
    );
    const authorization = CustomerAgentAuthorization.fromAuthority(
      authority.value
    );
    const administration = Layer.mergeAll(
      AdministrationAgentAccess.Default,
      // Previews read through the container's shared database pool.
      AdministrationAgentDocuments.Default.pipe(
        Layer.provide(
          InvoicePreviews.Default.pipe(
            Layer.provide(AccountingSnapshotKeyService.Default)
          )
        )
      ),
      AdministrationApiClient.Default.pipe(
        Layer.provide(administrationApiUnavailable)
      )
    ).pipe(
      Layer.provideMerge(AdministratorAgentAuthorization.Default),
      Layer.provide(AccountRoleGrants.Default)
    );
    // Agents carry no session cookie, so prices and bookings are read for
    // no signed-in customer, as the Vercel route reads them for an agent.
    const booking = CustomerBookingContainerServices.pipe(
      Layer.provide(signedOut)
    );
    const services = Layer.mergeAll(
      CustomerPassContainerLayers,
      CustomerPasses.Default,
      RememberedReferral.none,
      ContainerCheckoutStatusService,
      CustomerReservationHistoryService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            CustomerAccountLinkRepository.Default,
            ReservationAuthorDirectory.Default,
            ReviewSandboxHistory.FromSandbox
          )
        )
      ),
      SealedStateKeys.Default,
      administration,
      AgentToolAdmission.admittedAtEdge,
      AgentTrafficEvents.Default.pipe(
        Layer.provide(WorkspaceServerAnalyticsLayer)
      ),
      RequestBudget.Default,
      Layer.succeed(AgentToolLegacyRequests, "serve")
    ).pipe(
      Layer.provideMerge(booking),
      Layer.provideMerge(
        Layer.mergeAll(
          WorkspaceReservationRepository.Default,
          ReservationInvitees.Live,
          ReviewSandbox.Default,
          ReservationRecords.Provider,
          authorization
        )
      ),
      Layer.provideMerge(
        Layer.merge(ContainerDotypos, ConfiguredCloudTasksPublisher)
      ),
      Layer.provideMerge(shared)
    );
    // Built for each request, as on the Vercel route: release gates decide
    // per request, and a provider that fails to build fails only its request.
    return (request: Request) =>
      Effect.runPromise(
        rejectEventStreams(request).pipe(
          Effect.flatMap(
            Option.match({
              onSome: Effect.succeed,
              onNone: () =>
                answerAgentToolsMcp(request).pipe(Effect.provide(services)),
            })
          ),
          withWorkspaceRequestContext(request.headers),
          Effect.catchCause((cause) =>
            Effect.logError("Agent tool MCP request failed", { cause }).pipe(
              Effect.as(new Response(null, { status: 500 }))
            )
          )
        ),
        { signal: request.signal }
      );
  })
);
