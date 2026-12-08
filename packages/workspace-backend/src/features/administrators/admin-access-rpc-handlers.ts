import { Layer } from "effect";
import { StandaloneAccessCodeRpcHandlers } from "../access-codes/standalone-access-code-rpc-handlers";
import { RequireAdministratorLive } from "../account/auth/rpc-session";
import { AdminCliSessionRpcHandlers } from "../admin-cli/admin-cli-session-rpc-handlers";
import { AdministrationAccessRpcHandlers } from "./administration-access-rpc-handlers";
import { AdministratorRosterRpcHandlers } from "./administrator-roster-rpc-handlers";
import { AccountRoleGrants } from "./backend/account-role-grants.service";

/**
 * The administration access handlers, the website's page gate, and the
 * administrator gate the others run behind. Both gates read the grant from
 * the database on every call.
 */
export const AdminAccessRpcHandlers = Layer.mergeAll(
  AdminCliSessionRpcHandlers,
  AdministratorRosterRpcHandlers,
  StandaloneAccessCodeRpcHandlers,
  Layer.merge(AdministrationAccessRpcHandlers, RequireAdministratorLive).pipe(
    Layer.provide(AccountRoleGrants.Default)
  )
);
