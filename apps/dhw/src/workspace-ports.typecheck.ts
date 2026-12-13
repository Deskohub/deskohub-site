import type { SurfaceBindings } from "@deskohub/workspace-ports";
import type { Command } from "effect/cli";
import type { RegisteredAdapters } from "./command";

type Handlers = RegisteredAdapters["customer"]["groups"];
type StaffBindings = RegisteredAdapters["staff"]["bindings"];
export type CliPorts = SurfaceBindings<
  Command.Command.Any,
  {
    public: {
      resources: Handlers["resources"];
      discovery: RegisteredAdapters["customer"]["discovery"];
    };
    customer: Omit<Handlers, "resources">;
    administration: StaffBindings & {
      dashboard: {
        overview: RegisteredAdapters["administration"]["root"]["administration.getOverview"];
      };
    };
  }
>;
