import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
import { bookingView } from "@deskohub/workspace-backend/features/agent-tools/show-booking.tool";
import { Layer } from "effect";
import bookingWidgetHtml from "@/features/agent-tools/booking-widget/generated/booking-widget.html" with {
  type: "text",
};

/** The agent tools' views, bundled into the website. */
export const BundledAgentToolViewDocuments = Layer.succeed(
  AgentToolViewDocuments,
  new Map([[bookingView.uri, bookingWidgetHtml]])
);
