import { ReviewAccounts as Capability } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export class ReviewAccounts extends Capability {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
