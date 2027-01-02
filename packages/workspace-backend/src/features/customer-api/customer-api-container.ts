import { Context, Effect, Layer, Option } from "effect";
import { RequestBudget } from "../../shared/backend/request-budget/request-budget.service";
import { withWorkspaceRequestContext } from "../../shared/backend/workspace-request-context";
import { containerWebHandlerHost } from "../../shared/container-web-handler";
import { continueMutationsAfterDisconnect } from "../../shared/http-api-requests";
import { routerRequestContext } from "../../shared/router-request-context";
import { toWebHandler } from "../../shared/web-handler";
import {
  ContainerAccountReaders,
  ContainerAuthGateway,
} from "../account/auth/container-auth";
import { containerCustomerAuthentication } from "../account/auth/container-customer-authentication";
import { CustomerRequestOrigins } from "../account/auth/customer-request-origins.service";
import { AccountDeletionAuthority } from "../account/auth/delete-account-endpoint";
import { CustomerAccountContainerLayers } from "./customer-account-container-layers";
import { makeWorkspaceCustomerApiLayer } from "./customer-api";
import { CustomerApiGateway } from "./customer-api-gateway";
import { CustomerBookingContainerLayers } from "./customer-booking-container-layers";
import { customerContainerServices } from "./customer-container-services";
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
    const authentication = yield* containerCustomerAuthentication;
    const readers = yield* ContainerAccountReaders;
    if (auth === null || readers === null || Option.isNone(authentication))
      return null;
    const authContext = yield* Effect.context<ContainerAuthGateway>();
    // Effect.context also contains the outer router's middleware. The
    // customer routes have their own request and authorization checks.
    const shared = Layer.merge(
      yield* customerContainerServices,
      Layer.succeedContext(
        authContext.pipe(
          Context.pick(ContainerAuthGateway, AccountDeletionAuthority)
        )
      )
    );
    const services = Layer.mergeAll(
      CustomerAccountContainerLayers.pipe(Layer.provide(readers)),
      CustomerReservationContainerLayers,
      CustomerBookingContainerLayers,
      CustomerPassContainerLayers,
      authentication.value,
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
          ...(yield* containerWebHandlerHost),
          memoMap: Layer.makeMemoMapUnsafe(),
        }
      )
    );
  })
);
