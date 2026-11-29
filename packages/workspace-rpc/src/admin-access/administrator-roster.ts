import { RpcGroup } from "effect/rpc";
import { RequireAdministrator } from "../caller";

/** Who holds the administrator role. */
export class AdministratorRosterRpcs extends RpcGroup.make().middleware(
  RequireAdministrator
) {}
