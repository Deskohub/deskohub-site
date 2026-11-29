import "@/shared/polyfills/temporal";

import { CliAuthentication as Capability } from "@deskohub/workspace-backend/features/admin-cli/cli-authentication.service";
import { NodeCrypto } from "@effect/platform-node";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AccountRoleGrants } from "@/features/administrators/backend/account-role-grants.service";

export {
  type CliApprovalRequest,
  type CliSessionAdministrationItem,
  cliAuthenticationApprovalPath,
} from "@deskohub/workspace-backend/features/admin-cli/cli-authentication.service";

export class CliAuthentication extends Capability {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        NodeCrypto.layer,
        AccountRoleGrants.Live
      )
    )
  );
}
