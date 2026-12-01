// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  WithdrawalReleaseGate,
  withdrawalReleaseRunPolicy,
} from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-release-gate";
