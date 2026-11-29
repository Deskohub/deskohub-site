import { AccountRoleGrants as Capability } from "@deskohub/workspace-backend/features/administrators/backend/account-role-grants.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export type { AccountRoleGrant } from "@deskohub/workspace-backend/features/administrators/backend/account-role-grants.service";

export class AccountRoleGrants extends Capability {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
