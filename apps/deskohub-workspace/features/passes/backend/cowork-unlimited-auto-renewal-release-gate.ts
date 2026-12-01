// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  CoworkUnlimitedAutoRenewalReleaseGate,
  CoworkUnlimitedAutoRenewalReleaseGateForRun,
} from "@deskohub/workspace-backend/features/passes/backend/cowork-unlimited-auto-renewal-release-gate";
