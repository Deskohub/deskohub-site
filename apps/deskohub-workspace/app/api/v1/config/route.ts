import { Effect } from "effect";
import { mobileConfigResponse } from "@/shared/backend/mobile-client-compatibility.server";
import { defineWorkspaceRoute } from "@/shared/backend/workspace-route";

/** Compatibility floors used by Android clients before calling the customer API. */
export const GET = defineWorkspaceRoute(
  {
    operation: "mobileClientConfig",
    cancellation: "interrupt-on-disconnect",
    caller: "client",
  },
  () => Effect.succeed(mobileConfigResponse())
);
