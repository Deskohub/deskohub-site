import { AdministratorRosterRpcs } from "./admin-access/administrator-roster";
import { AdminCliSessionRpcs } from "./admin-access/cli-sessions";
import { AdministrationAccessRpcs } from "./admin-access/current-access";
import { StandaloneAccessCodeRpcs } from "./admin-access/standalone-access-codes";
import { CallerContext } from "./caller";

/**
 * Administration access: the roster, standalone access codes, Admin CLI
 * browser approvals, and the website's page gate. Every call but the gate
 * needs a current administrator grant.
 */
export const AdminAccessRpcs = AdminCliSessionRpcs.merge(
  AdministrationAccessRpcs,
  AdministratorRosterRpcs,
  StandaloneAccessCodeRpcs
).middleware(CallerContext);

export {
  AdminCliSessionRpcs,
  AdministrationAccessRpcs,
  AdministratorRosterRpcs,
  StandaloneAccessCodeRpcs,
};
