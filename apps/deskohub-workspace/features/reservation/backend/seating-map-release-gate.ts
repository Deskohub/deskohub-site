import type { SeatingMapReleaseGate as CheckoutGate } from "@deskohub/workspace-backend/features/reservation/backend/seating-map-release-gate";
import { ReleaseGate } from "@/features/feature-flags/backend/release-gate";

/** `seating_map`: table assignment from the seating map. */
export type SeatingMapReleaseGate = CheckoutGate;
export const SeatingMapReleaseGate = ReleaseGate<CheckoutGate>()(
  "@deskohub-workspace/reservation/SeatingMapReleaseGate",
  "seating_map"
);
