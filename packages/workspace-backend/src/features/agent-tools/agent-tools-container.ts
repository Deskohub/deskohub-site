import { Effect, Layer, ManagedRuntime, Option } from "effect";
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
 * Serves the customer MCP server in the Workspace API behind the
 * EdgeGateway, once Better Auth is configured; otherwise the surface answers
 * 503. Its services and every provider they reach build on the first
 * request, so the API starts without provider configuration.
 *
 * The EdgeGateway's Vercel route checks the per-IP tool-call limit before it
 * forwards a `tools/call`, so the container admits every call it receives.
 * The gateway relays only JSON exchanges, so 2025-era requests, which the
 * MCP SDK answers with event streams, are rejected.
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
      AdministrationAgentDocuments.Live,
      AdministrationApiClient.Default.pipe(
        Layer.provide(administrationApiUnavailable)
      )
    ).pipe(
      Layer.provideMerge(AdministratorAgentAuthorization.Default),
      Layer.provide(AccountRoleGrants.Default)
    );
    const services = Layer.mergeAll(
      // Agents carry no session cookie, so prices and bookings are read for
      // no signed-in customer, as the Vercel route reads them for an agent.
      CustomerBookingContainerServices.pipe(Layer.provide(signedOut)),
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
      Layer.succeed(AgentToolLegacyRequests, "reject")
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          WorkspaceReservationRepository.Default,
          ReservationInvitees.Default,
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
    const runtime = ManagedRuntime.make(services);
    yield* Effect.addFinalizer(() => runtime.disposeEffect);
    return (request: Request) =>
      runtime.runPromise(
        answerAgentToolsMcp(request).pipe(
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
