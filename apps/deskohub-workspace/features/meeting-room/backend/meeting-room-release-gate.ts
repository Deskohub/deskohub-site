// Registers the Next.js flag sources that the gate's `Live` decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

export {
  MeetingRoomReleaseGate,
  meetingRoomReleaseRunPolicy,
} from "@deskohub/workspace-backend/features/meeting-room/backend/meeting-room-release-gate";
