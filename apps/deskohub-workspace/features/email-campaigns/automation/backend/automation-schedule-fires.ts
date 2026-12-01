import "server-only";
// Registers the Next feature flag sources the moved services read.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  fireChunkSubjectSchema,
  planNextFire,
  type ScheduleFirePlan,
  scheduleDedupKey,
} from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-schedule-fires";
