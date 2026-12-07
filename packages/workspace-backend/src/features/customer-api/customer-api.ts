import { WorkspaceCustomerApiWithTeamTable } from "@deskohub/workspace-customer-api";
import { Layer } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { privateNoStoreResponses } from "../../shared/http-api-requests";
import { CustomerAccountApiHandlers } from "./customer-account-handlers";
import { CustomerBookingApiHandlers } from "./customer-booking-handlers";
import { CustomerCompaniesApiHandlers } from "./customer-company-handlers";
import { CustomerInvoicesApiHandlers } from "./customer-invoice-handlers";
import { CustomerPassApiHandlers } from "./customer-pass-handlers";
import {
  CustomerRequestOriginCheckLive,
  CustomerSessionAuthenticationLive,
} from "./customer-request-checks";
import { CustomerReservationsApiHandlers } from "./customer-reservation-handlers";
import { CustomerTeamTableApiHandlers } from "./customer-team-table-handlers";

/**
 * The customer API's HTTP app: every group's handlers behind the origin
 * check and session authentication, each routed request served in its own
 * request context, which the host's `requestContext` middleware provides,
 * and every response private and uncached. Each call builds its own router,
 * group handlers and global middleware, which capture the router they were
 * built with, so instances sharing a memo map must not share them. The
 * group services, the request origins, the authentication and the request
 * budget come from the host.
 */
export const makeWorkspaceCustomerApiLayer = <E, R>(
  requestContext: Layer.Layer<never, E, R>
) =>
  Layer.mergeAll(
    HttpApiBuilder.layer(WorkspaceCustomerApiWithTeamTable).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.fresh(CustomerAccountApiHandlers),
          Layer.fresh(CustomerReservationsApiHandlers),
          Layer.fresh(CustomerBookingApiHandlers),
          Layer.fresh(CustomerInvoicesApiHandlers),
          Layer.fresh(CustomerCompaniesApiHandlers),
          Layer.fresh(CustomerPassApiHandlers),
          Layer.fresh(CustomerTeamTableApiHandlers)
        )
      ),
      Layer.provide(
        Layer.mergeAll(
          CustomerRequestOriginCheckLive,
          CustomerSessionAuthenticationLive
        )
      )
    ),
    Layer.fresh(requestContext),
    Layer.fresh(privateNoStoreResponses)
  ).pipe(
    // Overrides the router `HttpRouter.toWebHandler` provides, which the
    // memo map would share between instances.
    Layer.provideMerge(Layer.fresh(HttpRouter.layer))
  );
