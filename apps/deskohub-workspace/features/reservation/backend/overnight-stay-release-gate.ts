// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  OvernightStayReleaseGate,
  overnightStayReleaseRunPolicy,
} from "@deskohub/workspace-backend/features/reservation/backend/overnight-stay-release-gate";
