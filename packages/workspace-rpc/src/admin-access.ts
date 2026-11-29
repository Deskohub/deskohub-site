import { CallerContext } from "./caller";
import { AdministratorRosterRpcs } from "./admin-access/administrator-roster";
import { AdminCliSessionRpcs } from "./admin-access/cli-sessions";
import { StandaloneAccessCodeRpcs } from "./admin-access/standalone-access-codes";

/**
 * Administration access: the roster, standalone access codes, and Admin CLI
 * browser approvals. Every call needs a current administrator grant.
 */
export const AdminAccessRpcs = AdminCliSessionRpcs.merge(
  AdministratorRosterRpcs,
  StandaloneAccessCodeRpcs
).middleware(CallerContext);

export { AdministratorRosterRpcs, AdminCliSessionRpcs, StandaloneAccessCodeRpcs };
