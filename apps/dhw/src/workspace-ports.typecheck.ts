import type { SurfaceBindings } from "@deskohub/workspace-ports";
import type { Command } from "effect/cli";
import type { overviewOperationBindings } from "./command";
import type { CustomerCommands } from "./customer.command";
import type { discoveryCommands } from "./discovery.command";
import type { StaffBindings } from "./staff-ports";

type Handlers = CustomerCommands;
export type CliPorts = SurfaceBindings<
  Command.Command.Any,
  {
    public: {
      resources: Handlers["resources"];
      discovery: typeof discoveryCommands;
    };
    customer: Omit<Handlers, "resources">;
    administration: StaffBindings & {
      dashboard: {
        overview: (typeof overviewOperationBindings)["administration.getOverview"];
      };
    };
  }
>;
