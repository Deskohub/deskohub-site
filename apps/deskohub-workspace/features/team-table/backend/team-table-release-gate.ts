import type { TeamTableReleaseGate as CheckoutGate } from "@deskohub/workspace-backend/features/team-table/backend/team-table-release-gate";
import { ReleaseGate } from "@/features/feature-flags/backend/release-gate";

/** `team_table_page`: the Team Table page and reservations. */
export type TeamTableReleaseGate = CheckoutGate;
export const TeamTableReleaseGate = ReleaseGate<CheckoutGate>()(
  "@deskohub-workspace/team-table/TeamTableReleaseGate",
  "team_table_page"
);

export { ensureTeamTableReservationsEnabled } from "@deskohub/workspace-backend/features/team-table/backend/team-table-release-gate";
