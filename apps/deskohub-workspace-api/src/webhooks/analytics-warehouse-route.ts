import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { serveDotyposCustomerSource } from "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source";
import {
  type DotyposCustomerSourceReadFailure,
  readDotyposCustomerSourceRequest,
  toDotyposCustomerSourceResponse,
} from "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source-response";
import type {
  DotyposCustomerSourcePage,
  DotyposCustomerSourceRequest,
} from "@deskohub/workspace-rpc/analytics-warehouse";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpServerResponse } from "effect/http";
import { publicRoute } from "./webhook-route";

/** Reads one page of the Dotypos customer source. */
export type DotyposCustomerSourceRead = (
  request: typeof DotyposCustomerSourceRequest.Type
) => Effect.Effect<
  typeof DotyposCustomerSourcePage.Encoded,
  DotyposCustomerSourceReadFailure
>;

/**
 * GET /analytics-warehouse/dotypos-customers over the given read. PostHog's
 * Custom REST warehouse source pulls allowlisted Dotypos customer fields
 * here with its bearer token; the read checks the token, and serves only in
 * production. The read takes its configuration from the service's. See the
 * `deskohub-dotypos` skill for the contract.
 */
export const dotyposCustomerSourceRoute = (read: DotyposCustomerSourceRead) =>
  Layer.unwrap(
    Effect.map(ConfigProvider.ConfigProvider, (configProvider) =>
      publicRoute({
        method: "GET",
        path: "/analytics-warehouse/dotypos-customers",
        operation: "analyticsWarehouseDotyposCustomers",
        failureMessage: "The Dotypos customer source is unavailable.",
        handle: (request) =>
          toDotyposCustomerSourceResponse(
            read(readDotyposCustomerSourceRequest(request))
          ).pipe(
            Effect.map(HttpServerResponse.fromWeb),
            Effect.provideService(ConfigProvider.ConfigProvider, configProvider)
          ),
      })
    )
  );

/** PostHog's warehouse pull of Dotypos customers, over the shared pool. */
export const analyticsWarehouseRoutes = () =>
  dotyposCustomerSourceRoute((request) =>
    serveDotyposCustomerSource(request).pipe(
      Effect.provide(WorkspaceDatabase.Default)
    )
  );
