export type { ReferralSignupIntent } from "@deskohub/workspace-backend/features/referrals/signup-intent.repository";

import { ReferralSignupIntentRepository as Capability } from "@deskohub/workspace-backend/features/referrals/signup-intent.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export class ReferralSignupIntentRepository extends Capability {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
