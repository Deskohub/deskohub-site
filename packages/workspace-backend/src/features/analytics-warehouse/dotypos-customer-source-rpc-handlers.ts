import { AnalyticsWarehouseRpcs } from "@deskohub/workspace-rpc/analytics-warehouse";
import { serveDotyposCustomerSource } from "./dotypos-customer-source";

/**
 * Builds the source's services per call, so the API starts without Dotypos
 * configuration or the source token.
 */
export const AnalyticsWarehouseRpcHandlers = AnalyticsWarehouseRpcs.toLayer({
  "AnalyticsWarehouse.dotyposCustomers": serveDotyposCustomerSource,
});
