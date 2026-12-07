import { LoginLifecycleRecords as Capability } from "@deskohub/workspace-backend/features/account/auth/login-lifecycle-records.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export class LoginLifecycleRecords extends Capability {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
