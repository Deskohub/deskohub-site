import type { WorkspaceAdminApi } from "@deskohub/workspace-admin-api";
import type {
  InteractiveHandler,
  SurfaceBindings,
} from "@deskohub/workspace-ports";
import type { customerActions } from "../agent-tools/customer-actions.tool";
import type {
  CustomerAgentTool,
  discoveryToolsFor,
} from "../agent-tools/customer-agent-catalog";
import type { subscriptionActions } from "../agent-tools/subscription.tool";
import type { StaffBindings } from "./staff-ports";

/** Staff tools are derived from these endpoints by deriveAdministrationOperationTools. */
type OverviewEndpoint =
  typeof WorkspaceAdminApi.groups.administration.endpoints.getOverview;

type Operations = typeof customerActions;
type Handlers = {
  [C in keyof Operations]: {
    [Op in keyof Operations[C]]: Operations[C][Op] extends { open: infer Run }
      ? Run
      : unknown;
  };
};
export type McpPorts = SurfaceBindings<
  InteractiveHandler | CustomerAgentTool | OverviewEndpoint,
  {
    public: {
      resources: Handlers["resources"];
      discovery: ReturnType<typeof discoveryToolsFor>;
    };
    customer: Omit<Handlers, "resources"> & {
      subscriptions: typeof subscriptionActions;
    };
    administration: StaffBindings & {
      dashboard: { overview: OverviewEndpoint };
    };
  }
>;
