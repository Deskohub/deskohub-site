import { RpcGroup } from "effect/rpc";
import { RequireAdministrator } from "../caller";

/** The administrator's own Admin CLI sessions and browser approvals. */
export class AdminCliSessionRpcs extends RpcGroup.make().middleware(
  RequireAdministrator
) {}
