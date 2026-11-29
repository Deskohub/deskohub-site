import {
  PostHogPersonPrivacyConfig as Config,
  getPostHogPersonPrivacyConfig,
} from "@deskohub/workspace-backend/shared/posthog-person-privacy";
import { Layer } from "effect";
import { env } from "@/env";

export {
  getPostHogPersonDeletionAttemptTimeout,
  getPostHogPersonDeletionWorstCaseDuration,
  getPostHogPersonPrivacyConfig,
  postHogPersonDeletionBudget,
} from "@deskohub/workspace-backend/shared/posthog-person-privacy";

export class PostHogPersonPrivacyConfig extends Config {
  static Default = Layer.sync(this, () => getPostHogPersonPrivacyConfig(env));
}
