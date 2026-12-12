import type { SurfaceBindings } from "@deskohub/workspace-ports";
import type { Command } from "effect/cli";
import type { overviewOperationBindings } from "./command";
import type { billing, subscriptions } from "./customer.command";
import type { discoveryCommands } from "./discovery.command";

export type CliPorts = SurfaceBindings<
  Command.Command.Any,
  {
    public: { discovery: typeof discoveryCommands };
    customer: {
      savedCards: { manage: typeof billing };
      subscriptions: typeof subscriptions;
    };
    administration: {
      dashboard: {
        overview: (typeof overviewOperationBindings)["administration.getOverview"];
      };
    };
  }
>;
