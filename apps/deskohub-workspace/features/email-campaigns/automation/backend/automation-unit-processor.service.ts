// Registers the Next feature flag sources the moved services read.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  type AutomationUnitOutcome,
  AutomationUnitProcessor,
} from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-processor.service";
// What the processor decides pass reminders by, since no host serves it.
export { StandaloneHostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
