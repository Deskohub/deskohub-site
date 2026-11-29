import { CustomerAccountRepository as Repository } from "@deskohub/workspace-backend/features/account/backend/customer-account.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export { tombstoneOrphanedAccounts } from "@deskohub/workspace-backend/features/account/backend/customer-account.repository";
export { ensureCustomerAccount } from "@deskohub/workspace-backend/features/account/backend/ensure-customer-account";

/** The lifecycle of the durable Workspace customer account. */
export class CustomerAccountRepository extends Repository {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
