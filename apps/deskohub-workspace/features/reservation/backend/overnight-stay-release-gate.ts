import type { OvernightStayReleaseGate as CheckoutGate } from "@deskohub/workspace-backend/features/reservation/backend/overnight-stay-release-gate";
import { ReleaseGate } from "@/features/feature-flags/backend/release-gate";
import type { ReleaseGateRunPolicy } from "@/features/feature-flags/backend/release-gate-run";

/** `overnight_stays`: overnight Open Space and Reserved Desk stays on every booking surface. */
export type OvernightStayReleaseGate = CheckoutGate;
export const OvernightStayReleaseGate = ReleaseGate<CheckoutGate>()(
  "@deskohub-workspace/reservation/OvernightStayReleaseGate",
  "overnight_stays"
);

// The overnight stay is an optional choice on an offering that stays
// bookable without it, so a run that fails beyond the gate's own fail-closed
// policy answers closed: the stay is not offered.
export const overnightStayReleaseRunPolicy = {
  whenRunFails: "close",
  failureCode: "reservation.overnight-stay-release-gate",
} as const satisfies ReleaseGateRunPolicy;

export { ensureCoworkStayOffered } from "@deskohub/workspace-backend/features/reservation/backend/overnight-stay-release-gate";
