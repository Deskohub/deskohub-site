// Registers the Next.js flag sources that each gate's `Live` decides over.
import "./workspace-feature-flag.service";

export {
  closeUnavailableRelease,
  ReleaseGate,
  type ReleaseGateClass,
  ReleaseGateUnavailableError,
  releaseFromValue,
} from "@deskohub/workspace-backend/features/feature-flags/backend/release-gate";
