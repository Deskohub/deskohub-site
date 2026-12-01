// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
