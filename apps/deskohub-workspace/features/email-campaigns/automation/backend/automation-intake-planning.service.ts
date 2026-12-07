// Registers the Next feature flag sources the moved services read.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  AutomationIntakePlanning,
  emptyAutomationIntakePlan,
} from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-intake-planning.service";
