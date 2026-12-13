import type { WorkspaceAdminApi } from "@deskohub/workspace-admin-api";
import type {
  InteractiveHandler,
  SurfaceBindings,
} from "@deskohub/workspace-ports";
import type {
  CustomerAgentTool,
  discoveryToolsFor,
} from "./customer-agent-catalog";
import type { openBillingTool } from "./open-billing.tool";
import type { subscriptionActions } from "./subscription.tool";

/** Staff tools are derived from these endpoints by deriveAdministrationOperationTools. */
type OverviewEndpoint =
  typeof WorkspaceAdminApi.groups.administration.endpoints.getOverview;

export type McpPorts = SurfaceBindings<
  InteractiveHandler | CustomerAgentTool | OverviewEndpoint,
  {
    public: { discovery: ReturnType<typeof discoveryToolsFor> };
    customer: {
      savedCards: { manage: typeof openBillingTool };
      subscriptions: typeof subscriptionActions;
    };
    administration: { dashboard: { overview: OverviewEndpoint } };
  }
>;
