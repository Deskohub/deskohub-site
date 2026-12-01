// Registers the Next feature flag sources the moved services read.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  AutomationUnitSlotLimits,
  AutomationUnitSlots,
  type EnqueuedAutomationUnit,
} from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-slots";
