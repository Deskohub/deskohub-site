import { Effect } from "effect";
import { prepareBrowserPassQuoteWithTransport } from "@/features/agent-tools/browser-pass-quote-transport.server";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";

/** An internal fetch for the mounted form. MCP results carry the quote summary. */
export const POST = defineWorkspaceRoute(
  {
    operation: "agentToolsWebMcpPrepareQuote",
    cancellation: "interrupt-on-disconnect",
    caller: "client",
  },
  (request: Request) =>
    prepareBrowserPassQuoteWithTransport(request).pipe(
      Effect.mapError(
        WorkspaceRouteFailure.internal(
          "The WebMCP quote could not be prepared."
        )
      )
    )
);
