// Registers the Next feature flag sources the moved services read.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  AutomationSchedulePlanning,
  emptyAutomationSchedulePlan,
} from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-schedule-planning.service";
