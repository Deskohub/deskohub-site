import type { OfficeReleaseGate as CheckoutGate } from "@deskohub/workspace-backend/features/office/backend/office-release-gate";
import { ReleaseGate } from "@/features/feature-flags/backend/release-gate";
import type { ReleaseGateRunPolicy } from "@/features/feature-flags/backend/release-gate-run";

/** `office_page`: the office page and office reservations. */
export type OfficeReleaseGate = CheckoutGate;
export const OfficeReleaseGate = ReleaseGate<CheckoutGate>()(
  "@deskohub-workspace/office/OfficeReleaseGate",
  "office_page"
);

// A run that fails beyond the gate's own fail-closed policy, such as a
// runtime that cannot start, rejects, so office pages and reservations error
// rather than answering not found.
export const officeReleaseRunPolicy = {
  whenRunFails: "reject",
} as const satisfies ReleaseGateRunPolicy;

export { ensureOfficeReservationsEnabled } from "@deskohub/workspace-backend/features/office/backend/office-release-gate";
