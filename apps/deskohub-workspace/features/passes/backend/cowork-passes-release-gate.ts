import type { CoworkPassesReleaseGate as CheckoutGate } from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
import { ReleaseGate } from "@/features/feature-flags/backend/release-gate";
import { releaseGateForRun } from "@/features/feature-flags/backend/release-gate-run";

export type CoworkPassesReleaseGate = CheckoutGate;
export const CoworkPassesReleaseGate = ReleaseGate<CheckoutGate>()(
  "@deskohub-workspace/passes/CoworkPassesReleaseGate",
  "cowork_passes"
);

export const CoworkPassesReleaseGateForRun = releaseGateForRun(
  CoworkPassesReleaseGate,
  {
    whenRunFails: "close",
    failureCode: "passes.cowork-passes-release-gate",
  }
);
