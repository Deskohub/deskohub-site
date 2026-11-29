import { recordMobileUpdate } from "@/features/mobile-updates/backend/mobile-update-transport.server";
import { defineWorkspaceRoute } from "@/shared/backend/workspace-route";

export const POST = defineWorkspaceRoute(
  {
    operation: "publishMobileUpdate",
    cancellation: "continue-after-disconnect",
    caller: "service",
  },
  recordMobileUpdate
);
