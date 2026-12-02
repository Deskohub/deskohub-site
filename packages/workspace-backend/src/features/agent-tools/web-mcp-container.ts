import { Effect, Layer, Option } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { AgentTrafficEvents } from "../../shared/backend/agent-traffic/agent-traffic-events";
import { WorkspaceServerAnalyticsLayer } from "../../shared/backend/analytics/workspace-server-analytics";
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import { withWorkspaceRequestContext } from "../../shared/backend/workspace-request-context";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { continueMutationsAfterDisconnect } from "../../shared/http-api-requests";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { ContainerAuthGateway } from "../account/auth/container-auth";
import { containerCustomerAuthentication } from "../account/auth/container-customer-authentication";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import {
  CustomerReservationHistoryService,
  ReviewSandboxHistory,
} from "../account/backend/customer-reservation-history.service";
import { ReservationAuthorDirectory } from "../account/backend/reservation-author-directory.service";
import { CustomerBookingContainerServices } from "../customer-api/customer-booking-container-layers";
import { CustomerPassContainerLayers } from "../customer-api/customer-pass-container-layers";
import { ContainerCheckoutStatusService } from "../customer-api/customer-reservation-container-layers";
import { CoworkPassesReleaseGateForRun } from "../passes/backend/cowork-passes-release-gate";
import { CustomerPasses } from "../passes/backend/customer-passes.service";
import { RememberedReferral } from "../referrals/remembered-referral.service";
import { ReservationRecords } from "../reservation/backend/reservation-records";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { ReviewSandbox } from "../review-accounts/backend/review-sandbox.service";
import { AgentToolAdmission } from "./agent-tool-admission.service";
import type { AgentToolViewDocuments } from "./agent-tool-view";
import { rejectEventStreams } from "./agent-tools-container";
import { answerWebMcp } from "./web-mcp";
import { WebMcpGateway } from "./web-mcp-gateway";

/**
 * Serves the site's WebMCP server in the Workspace API behind the
 * EdgeGateway, once Better Auth is configured; otherwise the surface answers
 * 503. Each request's session comes from its forwarded
 * `better-auth.session_token` cookie, and its services and every provider
 * they reach build for that request, so the API starts without provider
 * configuration and release gates decide per request.
 *
 * The forwarded request's URL carries the site's public origin, so a browser
 * call is accepted only from that origin. The EdgeGateway's Vercel route
 * checks the per-IP tool-call limit first, so the container admits every
 * call it receives. A started pass purchase runs on after its client
 * disconnects. The site's client sends unenveloped 2025-era requests, which
 * are served: each stateless reply stream closes after its one message, so
 * the gateway's buffered exchange completes. A `subscriptions/listen`
 * stream, which would stay open, is rejected.
 */
export const WebMcpGatewayContainer = Layer.effect(
  WebMcpGateway,
  Effect.gen(function* () {
    const auth = yield* ContainerAuthGateway;
    const authentication = yield* containerCustomerAuthentication;
    if (auth === null || Option.isNone(authentication)) return null;
    const shared = Layer.succeedContext(
      yield* Effect.context<
        | WorkspaceDatabase
        | WorkspaceDatabaseAdvisoryLock
        | ReviewAccounts
        | AgentToolViewDocuments
      >()
    );
    const links = CustomerAccountLinkRepository.Default;
    const sections = CustomerAccountSections.Default.pipe(Layer.provide(links));
    const currentAccount = CurrentCustomerAccount.resolvingThrough(
      CustomerDotyposAdapter.Default.pipe(Layer.provide(ContainerDotypos))
    ).pipe(Layer.provide(Layer.mergeAll(links, sections)));
    const services = Layer.mergeAll(
      currentAccount,
      CoworkPassesReleaseGateForRun,
      CustomerPassContainerLayers,
      CustomerPasses.Default,
      RememberedReferral.none,
      ContainerCheckoutStatusService,
      CustomerReservationHistoryService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            links,
            ReservationAuthorDirectory.Default,
            ReviewSandboxHistory.FromSandbox
          )
        )
      ),
      SealedStateKeys.Default,
      AgentToolAdmission.admittedAtEdge,
      AgentTrafficEvents.Default.pipe(
        Layer.provide(WorkspaceServerAnalyticsLayer)
      ),
      RequestBudget.Default
    ).pipe(
      Layer.provideMerge(CustomerBookingContainerServices),
      Layer.provideMerge(
        Layer.mergeAll(
          WorkspaceReservationRepository.Default,
          ReservationInvitees.Default,
          ReviewSandbox.Default,
          ReservationRecords.Provider,
          authentication.value
        )
      ),
      Layer.provideMerge(
        Layer.merge(ContainerDotypos, ConfiguredCloudTasksPublisher)
      ),
      Layer.provideMerge(shared)
    );
    return continueMutationsAfterDisconnect((request) =>
      Effect.runPromise(
        rejectEventStreams(request).pipe(
          Effect.flatMap(
            Option.match({
              onSome: Effect.succeed,
              onNone: () =>
                answerWebMcp(request, new URL(request.url).origin).pipe(
                  Effect.provide(services)
                ),
            })
          ),
          withWorkspaceRequestContext(request.headers),
          Effect.catchCause((cause) =>
            Effect.logError("WebMCP request failed", { cause }).pipe(
              Effect.as(new Response(null, { status: 500 }))
            )
          )
        ),
        { signal: request.signal }
      )
    );
  })
);
