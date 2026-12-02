import { Effect, Layer } from "effect";
import { withWorkspaceRequestContext } from "../../shared/backend/workspace-request-context";
import { continueMutationsAfterDisconnect } from "../../shared/http-api-requests";
import { routerRequestContext } from "../../shared/router-request-context";
import { toWebHandler } from "../../shared/web-handler";
import { ContainerAuthGateway } from "../account/auth/container-auth";
import {
  type AdminApiProcessServices,
  provideAdminApiContainerServices,
} from "./admin-api-container-layers";
import { AdminApiGateway } from "./admin-api-gateway";
import { CliClientCompatibilityLive } from "./cli-client-version";
import {
  CliBearerAuthenticationLive,
  CliSessionAdministrationAuthenticationLive,
  makeWorkspaceAdminApiLayer,
} from "./workspace-admin-api";

/** Each routed request runs in its own context, from its forwarded headers. */
const containerRequestContext = routerRequestContext((headers) =>
  withWorkspaceRequestContext(headers)
);

/**
 * Serves the administration API in the Workspace API behind the
 * EdgeGateway, once the public origin is configured; otherwise the surface
 * answers 503. The handler and every provider it reaches build on the first
 * request, so the API starts without provider configuration. Each request
 * authenticates by its forwarded CLI bearer token.
 */
export const AdminApiGatewayContainer = Layer.effect(
  AdminApiGateway,
  Effect.gen(function* () {
    const auth = yield* ContainerAuthGateway;
    if (auth === null) return null;
    const shared = Layer.succeedContext(
      yield* Effect.context<AdminApiProcessServices>()
    );
    return continueMutationsAfterDisconnect(
      toWebHandler(
        makeWorkspaceAdminApiLayer({
          authentication: CliSessionAdministrationAuthenticationLive,
          sessionAuthentication: CliBearerAuthenticationLive,
          clientCompatibility: CliClientCompatibilityLive,
          requestContext: containerRequestContext,
        }).pipe(provideAdminApiContainerServices(shared)),
        {
          // Each routed request carries its own headers, so the host reads none.
          layer: Layer.empty,
          memoMap: Layer.makeMemoMapUnsafe(),
        }
      )
    );
  })
);
