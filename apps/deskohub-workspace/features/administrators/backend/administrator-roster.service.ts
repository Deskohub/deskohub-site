import { AdministratorRoster as Capability } from "@deskohub/workspace-backend/features/administrators/backend/administrator-roster.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AccountRoleGrants } from "./account-role-grants.service";

export class AdministratorRoster extends Capability {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(AccountRoleGrants.Live, WorkspaceDatabase.Default)
    )
  );
}

export {
  AdministratorAccountNotFoundError,
  AdministratorReviewAccountError,
  AdministratorSelfRevocationError,
} from "@deskohub/workspace-backend/features/administrators/backend/administrator-roster.service";
