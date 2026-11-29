import { RpcGroup } from "effect/rpc";
import { RequireAdministrator } from "../caller";

/** Door codes an administrator issues outside a reservation. */
export class StandaloneAccessCodeRpcs extends RpcGroup.make().middleware(
  RequireAdministrator
) {}
