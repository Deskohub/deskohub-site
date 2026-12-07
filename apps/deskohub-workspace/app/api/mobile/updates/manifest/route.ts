import { readMobileManifest } from "@/features/mobile-updates/backend/mobile-update-transport.server";
import { defineWorkspaceRoute } from "@/shared/backend/workspace-route";

export const GET = defineWorkspaceRoute(
  {
    operation: "mobileUpdateManifest",
    cancellation: "interrupt-on-disconnect",
    caller: "client",
  },
  readMobileManifest
);
