import { AdminCliApi } from "@deskohub/workspace-admin-api";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { withWorkspaceRequestContext } from "../../shared/backend/workspace-request-context";
import { containerWebHandlerHost } from "../../shared/container-web-handler";
import { continueMutationsAfterDisconnect } from "../../shared/http-api-requests";
import { routerRequestContext } from "../../shared/router-request-context";
import { toWebHandler } from "../../shared/web-handler";
import { ContainerAuthGateway } from "../account/auth/container-auth";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  type AdminApiProcessServices,
  provideAdminApiContainerServices,
} from "./admin-api-container-layers";
import { AdminApiGateway } from "./admin-api-gateway";
import { CliAuthentication } from "./cli-authentication.service";
import { CliAuthenticationAdmission } from "./cli-authentication-admission.service";
import { CliClientCompatibilityLive } from "./cli-client-version";
import {
  CliBearerAuthenticationLive,
  CliSessionAdministrationAuthenticationLive,
  makeAdminCliApiLayer,
  makeWorkspaceAdminApiLayer,
} from "./workspace-admin-api";

/** Each routed request runs in its own context, from its forwarded headers. */
const containerRequestContext = routerRequestContext((headers) =>
  withWorkspaceRequestContext(headers)
);

const cliGroupRoutes = new Set(
  Object.values(AdminCliApi.endpoints).map(
    (endpoint) => `${endpoint.method} ${endpoint.path}`
  )
);

const isCliGroupRoute = (request: Request): boolean => {
  const pathname = new URL(request.url).pathname;
  return (
    cliGroupRoutes.has(`${request.method} ${pathname}`) ||
    (request.method === "HEAD" && cliGroupRoutes.has(`GET ${pathname}`))
  );
};

/**
 * Serves the administration API in the Workspace API behind the
 * EdgeGateway, once the public origin is configured; otherwise the surface
 * answers 503. The CLI group builds on its own database-backed services so
 * CLI info, handshake, and session checks do not require external provider
 * configuration; every other administration group builds on its first request.
 * Each request authenticates by its forwarded CLI bearer token.
 */
export const AdminApiGatewayContainer = Layer.effect(
  AdminApiGateway,
  Effect.gen(function* () {
    const auth = yield* ContainerAuthGateway;
    if (auth === null) return null;
    // Keep enclosing router middleware out of the nested administration API.
    const shared = Layer.succeedContext(
      (yield* Effect.context<AdminApiProcessServices>()).pipe(
        Context.pick(
          WorkspaceDatabase,
          WorkspaceDatabaseAdvisoryLock,
          ReviewAccounts
        )
      )
    );
    const host = {
      ...(yield* containerWebHandlerHost),
      memoMap: Layer.makeMemoMapUnsafe(),
    };
    const serveCliApi = toWebHandler(
      makeAdminCliApiLayer({
        sessionAuthentication: CliBearerAuthenticationLive,
        requestContext: containerRequestContext,
      }).pipe(
        Layer.provide(
          Layer.merge(
            CliAuthenticationAdmission.AdmittedAtEdge,
            CliAuthentication.WithDependencies
          )
        ),
        Layer.provide(shared)
      ),
      host
    );
    const serveWorkspaceAdminApi = toWebHandler(
      makeWorkspaceAdminApiLayer({
        authentication: CliSessionAdministrationAuthenticationLive,
        sessionAuthentication: CliBearerAuthenticationLive,
        clientCompatibility: CliClientCompatibilityLive,
        requestContext: containerRequestContext,
      }).pipe(provideAdminApiContainerServices(shared)),
      host
    );
    return continueMutationsAfterDisconnect((request) =>
      isCliGroupRoute(request)
        ? serveCliApi(request)
        : serveWorkspaceAdminApi(request)
    );
  })
);
