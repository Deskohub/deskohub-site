export type {
  CustomerAccountActivityState,
  CustomerAccountLinkError,
} from "@deskohub/workspace-backend/features/account/backend/customer-account-link.repository";

import { CustomerAccountLinkRepository as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-account-link.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export class CustomerAccountLinkRepository extends Capability {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
