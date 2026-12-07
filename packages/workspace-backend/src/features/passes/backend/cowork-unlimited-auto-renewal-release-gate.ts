import { ReleaseGate } from "../../feature-flags/backend/release-gate";
import { releaseGateForRun } from "../../feature-flags/backend/release-gate-run";

export class CoworkUnlimitedAutoRenewalReleaseGate extends ReleaseGate<CoworkUnlimitedAutoRenewalReleaseGate>()(
  "@deskohub-workspace/passes/CoworkUnlimitedAutoRenewalReleaseGate",
  "cowork_unlimited_auto_renewal"
) {}

export const CoworkUnlimitedAutoRenewalReleaseGateForRun = releaseGateForRun(
  CoworkUnlimitedAutoRenewalReleaseGate,
  {
    whenRunFails: "close",
    failureCode: "passes.cowork-unlimited-auto-renewal-release-gate",
  }
);
