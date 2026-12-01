// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  ensureTeamTableReservationsEnabled,
  TeamTableReleaseGate,
} from "@deskohub/workspace-backend/features/team-table/backend/team-table-release-gate";
