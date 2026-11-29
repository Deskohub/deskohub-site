import { AdministratorRosterRpcs } from "./admin-access/administrator-roster";
import { AdminCliSessionRpcs } from "./admin-access/cli-sessions";
import { StandaloneAccessCodeRpcs } from "./admin-access/standalone-access-codes";
import { CallerContext } from "./caller";

/**
 * Administration access: the roster, standalone access codes, and Admin CLI
 * browser approvals. Every call needs a current administrator grant.
 */
export const AdminAccessRpcs = AdminCliSessionRpcs.merge(
  AdministratorRosterRpcs,
  StandaloneAccessCodeRpcs
).middleware(CallerContext);

export {
  AdminCliSessionRpcs,
  AdministratorRosterRpcs,
  StandaloneAccessCodeRpcs,
};
