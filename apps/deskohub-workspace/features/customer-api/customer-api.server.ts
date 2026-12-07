import "server-only";

import { makeWorkspaceCustomerApiLayer } from "@deskohub/workspace-backend/features/customer-api/customer-api";
import { Layer } from "effect";
import { workspaceCustomerRequestOrigins } from "@/features/account/backend/auth/customer-request-origins.service";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { RequestBudget } from "@/shared/backend/request-budget/request-budget.service";
import { toWorkspaceWebHandler } from "@/shared/backend/workspace-effect";
import { continueMutationsAfterDisconnect } from "@/shared/backend/workspace-http-api-route";
import { WorkspaceRouterRequestContext } from "@/shared/backend/workspace-router-request-context";
import { CustomerAccountLayers } from "./customer-account-layers";
import { CustomerBookingCatalogLayers } from "./customer-booking-catalog-layers";
import { CustomerBookingCheckoutLayers } from "./customer-booking-checkout-layers";
import { CustomerPassLayers } from "./customer-pass-layers";
import { CustomerReservationLayers } from "./customer-reservation-layers";

/** The Workspace services behind the customer API. */
const provideWorkspaceCustomerApiServices = <A, E, R>(
  layer: Layer.Layer<A, E, R>
) =>
  layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAccountLayers.Live,
        CustomerReservationLayers.Live,
        CustomerBookingCatalogLayers.Live,
        CustomerBookingCheckoutLayers.Live,
        CustomerPassLayers.Live,
        CustomerAuthentication.Default,
        workspaceCustomerRequestOrigins,
        RequestBudget.Live
      )
    )
  );

/**
 * Serves a customer API request. A mutation runs to completion after its
 * client disconnects; a GET stops with it.
 */
export const handleWorkspaceCustomerApiRequest =
  continueMutationsAfterDisconnect(
    toWorkspaceWebHandler(
      provideWorkspaceCustomerApiServices(
        makeWorkspaceCustomerApiLayer(WorkspaceRouterRequestContext)
      )
    )
  );
