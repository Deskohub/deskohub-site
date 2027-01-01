import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { Effect, Layer, Option, type Schema } from "effect";
import { AgentTrafficEvents } from "../../shared/backend/agent-traffic/agent-traffic-events";
import { WorkspaceServerAnalyticsLayer } from "../../shared/backend/analytics/workspace-server-analytics";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import { withWorkspaceRequestContext } from "../../shared/backend/workspace-request-context";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { containerWebHandlerHost } from "../../shared/container-web-handler";
import { continueMutationsAfterDisconnect } from "../../shared/http-api-requests";
import { routerRequestContext } from "../../shared/router-request-context";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { toWebHandler, type WebHandlerHost } from "../../shared/web-handler";
import { ContainerAuthGateway } from "../account/auth/container-auth";
import {
  CustomerAgentAuthorization,
  CustomerAgentTokenAuthority,
  customerAuthenticationForAgent,
} from "../account/backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "../account/backend/auth/customer-agent-client-directory.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import {
  CustomerReservationHistoryService,
  ReviewSandboxHistory,
} from "../account/backend/customer-reservation-history.service";
import { ReservationAuthorDirectory } from "../account/backend/reservation-author-directory.service";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { InvoicePreviews } from "../accounting/admin/invoice-previews.service";
import { provideAdminApiContainerServices } from "../admin-cli/admin-api-container-layers";
import { AdministrationActionLog } from "../admin-cli/administration-action-log.service";
import { CliAuthentication } from "../admin-cli/cli-authentication.service";
import { AdministrationAgentAccess } from "../administration-agent-tools/administration-agent-access";
import { AdministrationAgentDocuments } from "../administration-agent-tools/administration-agent-documents";
import {
  AdministrationApiClient,
  AdministrationApiTransport,
} from "../administration-agent-tools/administration-api-client";
import {
  assistantListSessionsEndpoint,
  makeAdministrationAssistantApiLayer,
  makeAdministrationAssistantSessionsApiLayer,
} from "../administration-agent-tools/administration-assistant-api";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { AdministratorAgentAuthorization } from "../administrators/backend/administrator-agent-authorization.service";
import { AdministratorAssistantConnections } from "../administrators/backend/administrator-assistant-connections.service";
import {
  ContainerAccountContact,
  ContainerAccountSections,
  ContainerCurrentAccount,
  ContainerCustomerProfile,
  ContainerReservationOwnership,
} from "../customer-api/container-customer-account";
import { CustomerBookingContainerServices } from "../customer-api/customer-booking-container-layers";
import { customerContainerServices } from "../customer-api/customer-container-services";
import { CustomerPassContainerLayers } from "../customer-api/customer-pass-container-layers";
import { ContainerCheckoutStatusService } from "../customer-api/customer-reservation-container-layers";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { CoworkPassesReleaseGateForRun } from "../passes/backend/cowork-passes-release-gate";
import { CoworkUnlimitedAutoRenewalReleaseGateForRun } from "../passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { CustomerPasses } from "../passes/backend/customer-passes.service";
import { RememberedReferral } from "../referrals/remembered-referral.service";
import { ReservationRecords } from "../reservation/backend/reservation-records";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import { ReviewSandbox } from "../review-accounts/backend/review-sandbox.service";
import { AgentToolAdmission } from "./agent-tool-admission.service";
import {
  AgentToolLegacyRequests,
  rejectEventStreams,
} from "./agent-tool-mcp-handler";
import { AgentToolViewDocuments } from "./agent-tool-view";
import { AgentToolsGateway } from "./agent-tools-gateway";
import { answerAgentToolsMcpWithCustomerTools } from "./agent-tools-mcp";
import {
  CurrentCustomerAgentGrant,
  type CustomerAgentCaller,
  CustomerAgentCallServices,
} from "./customer-agent-caller";
import type { CustomerAgentTool } from "./customer-agent-catalog";
import { getReservationStatusTool } from "./get-reservation-status.tool";
import { listMyReservationsTool } from "./list-my-reservations.tool";

/**
 * Connects the container's MCP tools to its in-process assistant API.
 * Session reads can start even when an unrelated provider prevents the full API
 * from building.
 */
export const containerAdministrationApiClient = <A, E, B, F>(
  api: Parameters<typeof toWebHandler<A, E>>[0],
  sessionsApi: Parameters<typeof toWebHandler<B, F>>[0],
  hostOptions: Pick<WebHandlerHost, "layer" | "configuration"> = {
    layer: Layer.empty,
  }
) => {
  const host = { ...hostOptions, memoMap: Layer.makeMemoMapUnsafe() };
  const serveApi = continueMutationsAfterDisconnect(toWebHandler(api, host));
  const serveSessions = toWebHandler(sessionsApi, host);
  const transport = (request: Request) =>
    request.method === assistantListSessionsEndpoint.method &&
    new URL(request.url).pathname === assistantListSessionsEndpoint.path
      ? serveSessions(request)
      : serveApi(request);

  return AdministrationApiClient.Default.pipe(
    Layer.provide(Layer.succeed(AdministrationApiTransport, transport))
  );
};

const signedOut = Layer.succeed(CustomerAuthentication, {
  currentUser: Effect.succeed(null),
});

const containerCustomerAccountServices = Layer.mergeAll(
  ContainerAccountSections,
  ContainerCurrentAccount,
  ContainerCustomerProfile,
  ContainerAccountContact,
  ContainerReservationOwnership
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
    const assistantHost = yield* containerWebHandlerHost;
    const authority = yield* Effect.serviceOption(CustomerAgentTokenAuthority);
    if (auth === null || Option.isNone(authority)) return null;
    // Only the services needed by the two nested routers cross this boundary.
    const assistantProcessServices = Layer.merge(
      yield* customerContainerServices,
      Layer.succeed(AgentToolViewDocuments, yield* AgentToolViewDocuments)
    );
    const hostServices = Layer.merge(
      assistantProcessServices,
      assistantHost.layer
    );
    const hostCallEnvironment = Layer.merge(
      hostServices,
      assistantHost.configuration
    );
    const authorization = CustomerAgentAuthorization.fromAuthority(
      authority.value
    );
    const clientDirectory = yield* Effect.serviceOption(
      CustomerAgentClientDirectory
    );
    if (Option.isNone(clientDirectory)) return null;
    const requestContext = routerRequestContext((headers) =>
      withWorkspaceRequestContext(headers)
    );
    const assistantAuthentication = Layer.mergeAll(
      Layer.succeed(CustomerAgentClientDirectory, clientDirectory.value),
      AdministratorAgentAuthorization.Default.pipe(
        Layer.provide(AccountRoleGrants.Default)
      ),
      AdministratorAssistantConnections.Default
    ).pipe(Layer.provideMerge(authorization));
    const assistantApi = makeAdministrationAssistantApiLayer(
      requestContext
    ).pipe(
      provideAdminApiContainerServices(assistantProcessServices),
      Layer.provide(assistantAuthentication),
      Layer.provide(assistantProcessServices)
    );
    const assistantSessionsApi = makeAdministrationAssistantSessionsApiLayer(
      requestContext
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          assistantAuthentication,
          CliAuthentication.WithDependencies,
          AdministrationActionLog.Default
        )
      ),
      Layer.provide(assistantProcessServices)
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
      containerAdministrationApiClient(
        assistantApi,
        assistantSessionsApi,
        assistantHost
      )
    ).pipe(
      Layer.provideMerge(AdministratorAgentAuthorization.Default),
      Layer.provide(AccountRoleGrants.Default)
    );
    // Signed-in calls resolve their verified caller through this host's
    // database, advisory lock, review accounts, Dotypos, and configuration.
    const containerCallServices = Layer.succeed(CustomerAgentCallServices, {
      forCaller: ({ grant, accessToken }) =>
        Layer.merge(
          Layer.succeed(CurrentCustomerAgentGrant, grant),
          containerCustomerAccountServices.pipe(
            Layer.provideMerge(customerAuthenticationForAgent(accessToken)),
            Layer.provide(hostCallEnvironment)
          )
        ).pipe(Layer.orDie),
    });
    // Agents carry no session cookie, so prices and bookings are read for
    // no signed-in customer, as the Vercel route reads them for an agent.
    const booking = CustomerBookingContainerServices.pipe(
      Layer.provide(signedOut)
    );
    const reservationHistory = CustomerReservationHistoryService.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          CustomerAccountLinkRepository.Default,
          ReservationAuthorDirectory.Default,
          ReviewSandboxHistory.FromSandbox.pipe(
            Layer.provide(ReviewSandbox.Default)
          ),
          ReservationRecords.Provider
        ).pipe(Layer.provideMerge(ContainerDotypos))
      ),
      Layer.orDie
    );
    const reservationStatus = Layer.mergeAll(
      ContainerCheckoutStatusService,
      WorkspaceReservationRepository.Default,
      ReservationInvitees.LiveOverDatabase,
      ReviewSandbox.Default
    ).pipe(Layer.orDie);
    // Customer calls build their provider graph after MCP dispatch. Listing
    // tools and calling administration tools only need the gateway services.
    const customerTools = Layer.mergeAll(
      CustomerPassContainerLayers,
      CustomerPasses.Default,
      RememberedReferral.none,
      reservationHistory,
      reservationStatus,
      SealedStateKeys.Default
    ).pipe(
      Layer.provideMerge(booking),
      Layer.provideMerge(
        Layer.merge(ContainerDotypos, ConfiguredCloudTasksPublisher)
      ),
      Layer.orDie
    );
    const services = Layer.mergeAll(
      CoworkUnlimitedAutoRenewalReleaseGateForRun.pipe(
        Layer.provide(StandaloneFeatureFlagSourcesLayer)
      ),
      CoworkPassesReleaseGateForRun.pipe(
        Layer.provide(StandaloneFeatureFlagSourcesLayer)
      ),
      administration,
      AgentToolAdmission.admittedAtEdge,
      AgentTrafficEvents.Default.pipe(
        Layer.provide(WorkspaceServerAnalyticsLayer)
      ),
      RequestBudget.Default,
      Layer.succeed(AgentToolLegacyRequests, "serve"),
      containerCallServices
    ).pipe(Layer.provideMerge(authorization), Layer.provideMerge(hostServices));
    const runCustomerTool = (
      tool: CustomerAgentTool,
      args: Schema.Json,
      caller?: Option.Option<CustomerAgentCaller>
    ) => {
      if (tool === listMyReservationsTool) {
        return listMyReservationsTool
          .call(args, caller)
          .pipe(Effect.provide(reservationHistory));
      }
      if (tool === getReservationStatusTool) {
        return getReservationStatusTool
          .call(args, caller)
          .pipe(Effect.provide(reservationStatus));
      }
      return tool.call(args, caller).pipe(Effect.provide(customerTools));
    };
    const prepareCustomerTool = (tool: CustomerAgentTool) => ({
      ...tool,
      call: (args: Schema.Json, caller?: Option.Option<CustomerAgentCaller>) =>
        Effect.suspend(() => runCustomerTool(tool, args, caller)).pipe(
          Effect.catchDefect((defect) =>
            Effect.fail(
              AgentToolError.unavailable(tool.unavailableCode)(defect)
            )
          )
        ),
    });
    // Built for each request, as on the Vercel route: release gates decide
    // per request, and a provider that fails to build fails only its request.
    return (request: Request) =>
      Effect.runPromise(
        rejectEventStreams(request).pipe(
          Effect.flatMap(
            Option.match({
              onSome: Effect.succeed,
              onNone: () =>
                answerAgentToolsMcpWithCustomerTools(
                  request,
                  prepareCustomerTool
                ).pipe(Effect.provide(services)),
            })
          ),
          withWorkspaceRequestContext(request.headers),
          Effect.provide(assistantHost.configuration),
          Effect.catchCause((cause) =>
            Effect.logError("Agent tool MCP request failed", { cause }).pipe(
              Effect.as(new Response(null, { status: 500 }))
            )
          ),
          Effect.annotateLogs({ surface: "customer", method: request.method })
        ),
        { signal: request.signal }
      );
  })
);
