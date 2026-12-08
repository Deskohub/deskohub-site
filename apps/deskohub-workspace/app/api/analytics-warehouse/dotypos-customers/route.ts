import {
  readDotyposCustomerSourceRequest,
  toDotyposCustomerSourceResponse,
} from "@deskohub/workspace-backend/features/analytics-warehouse/dotypos-customer-source-response";
import { readDotyposCustomerSourceWithTransport } from "@/features/analytics-warehouse/backend/dotypos-customer-source-transport.server";
import { defineWorkspaceRoute } from "@/shared/backend/workspace-route";

/**
 * GET /api/analytics-warehouse/dotypos-customers
 *
 * PostHog's Custom REST warehouse source pulls allowlisted Dotypos customer
 * fields here. Production only; see the `deskohub-dotypos` skill for the
 * contract and the PostHog configuration.
 */
export const GET = defineWorkspaceRoute(
  {
    operation: "analyticsWarehouseDotyposCustomers",
    cancellation: "interrupt-on-disconnect",
    caller: "service",
  },
  (request: Request) =>
    toDotyposCustomerSourceResponse(
      readDotyposCustomerSourceWithTransport(
        readDotyposCustomerSourceRequest(request)
      )
    )
);
