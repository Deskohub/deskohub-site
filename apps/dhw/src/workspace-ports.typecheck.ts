import type { SurfaceBindings } from "@deskohub/workspace-ports";
import type { Command } from "effect/cli";
import type { RegisteredAdapters } from "./command";

type Customer = RegisteredAdapters["customer"]["registered"];
type Handlers = Customer["groups"]["bindings"];
type StaffBindings = RegisteredAdapters["staff"]["bindings"];
export type CliPorts = SurfaceBindings<
  Command.Command.Any,
  {
    public: {
      resources: Handlers["resources"];
      discovery: Customer["discovery"]["bindings"];
    };
    customer: Omit<Handlers, "resources">;
    administration: StaffBindings & {
      dashboard: {
        overview: RegisteredAdapters["administration"]["root"]["administration.getOverview"];
      };
    };
  }
>;
