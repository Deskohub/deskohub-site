import { Config, Effect, Layer, Option, Redacted } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import {
  currentRequestHeaders,
  withWorkspaceRequestContext,
} from "../../shared/backend/workspace-request-context";
import { continueMutationsAfterDisconnect } from "../../shared/http-api-requests";
import { routerRequestContext } from "../../shared/router-request-context";
import { toWebHandler } from "../../shared/web-handler";
import { ContainerAuthGateway } from "../account/auth/container-auth";
import { CustomerRequestOrigins } from "../account/auth/customer-request-origins.service";
import { WorkspaceSessionAuthority } from "../account/auth/rpc-session";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import type { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { CustomerAccountContainerLayers } from "./customer-account-container-layers";
import { makeWorkspaceCustomerApiLayer } from "./customer-api";
import { CustomerApiGateway } from "./customer-api-gateway";
import { CustomerBookingContainerLayers } from "./customer-booking-container-layers";
import { CustomerPassContainerLayers } from "./customer-pass-container-layers";
import { CustomerReservationContainerLayers } from "./customer-reservation-container-layers";

/** Each routed request runs in its own context, from its forwarded headers. */
const containerRequestContext = routerRequestContext((headers) =>
  withWorkspaceRequestContext(headers)
);

/**
 * Serves the customer API in the Workspace API behind the EdgeGateway, once
 * Better Auth is configured; otherwise the surface answers 503. The handler
 * and every provider it reaches build on the first request, so the API
 * starts without provider configuration. Each request's session comes from
 * its forwarded `better-auth.session_token` cookie.
 */
export const CustomerApiGatewayContainer = Layer.effect(
  CustomerApiGateway,
  Effect.gen(function* () {
    const auth = yield* ContainerAuthGateway;
    const sessions = yield* Effect.serviceOption(WorkspaceSessionAuthority);
    if (auth === null || Option.isNone(sessions)) return null;
    const secrets = yield* Config.option(
      Config.Redacted("BETTER_AUTH_SECRETS")
    );
    const shared = Layer.succeedContext(
      yield* Effect.context<
        | WorkspaceDatabase
        | WorkspaceDatabaseAdvisoryLock
        | ReviewAccounts
        | ContainerAuthGateway
      >()
    );
    const authentication = CustomerAuthentication.fromAuthority({
      readBetterAuthSecretsRaw: () =>
        Option.match(secrets, {
          onNone: () => undefined,
          onSome: Redacted.value,
        }),
      phases: {
        requestHeaders: currentRequestHeaders,
        loadAuthority: async () => ({
          auth: { api: { getSession: sessions.value.getSession } },
        }),
      },
    });
    const services = Layer.mergeAll(
      CustomerAccountContainerLayers,
      CustomerReservationContainerLayers,
      CustomerBookingContainerLayers,
      CustomerPassContainerLayers,
      authentication,
      CustomerRequestOrigins.fromAuthority({
        isTrustedOrigin: auth.isTrustedOrigin,
      }),
      RequestBudget.Default
    ).pipe(Layer.provideMerge(shared));
    return continueMutationsAfterDisconnect(
      toWebHandler(
        makeWorkspaceCustomerApiLayer(containerRequestContext).pipe(
          Layer.provide(services)
        ),
        {
          // Each routed request carries its own headers, so the host reads none.
          layer: Layer.empty,
          memoMap: Layer.makeMemoMapUnsafe(),
        }
      )
    );
  })
);
