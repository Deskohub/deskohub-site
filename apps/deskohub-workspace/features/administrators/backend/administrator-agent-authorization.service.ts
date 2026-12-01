import { AdministratorAgentAuthorization as Capability } from "@deskohub/workspace-backend/features/administrators/backend/administrator-agent-authorization.service";
import { Layer } from "effect";
import { CustomerAgentAuthorization } from "@/features/account/backend/auth/customer-agent-authorization.service";
import { AccountRoleGrants } from "./account-role-grants.service";

export class AdministratorAgentAuthorization extends Capability {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(CustomerAgentAuthorization.Default, AccountRoleGrants.Live)
    )
  );
}
