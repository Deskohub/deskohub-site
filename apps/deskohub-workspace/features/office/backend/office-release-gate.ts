// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  ensureOfficeReservationsEnabled,
  OfficeReleaseGate,
  officeReleaseRunPolicy,
} from "@deskohub/workspace-backend/features/office/backend/office-release-gate";
