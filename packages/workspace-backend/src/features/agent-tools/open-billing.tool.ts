import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { savedCardHandoff } from "@deskohub/workspace-ports";
import { Effect, Schema } from "effect";
import { workspaceCallbackOriginConfig } from "../../shared/deployment/workspace-url.config";
import {
  agentToolLocaleField,
  defineSignedInAgentTool,
  getAgentToolLocale,
} from "./agent-tool";

const input = Schema.Struct({ locale: agentToolLocaleField });

/** A link only. No account data, provider reference or payment authority. */
export const openBillingTool = defineSignedInAgentTool({
  name: "open_billing",
  title: "Open Deskohub Workspace Billing",
  description:
    "Give the customer the link to manage their own payment methods where available. Never ask for card details or report a change based on this link.",
  input,
  output: Schema.Struct({
    status: Schema.Literal("customer_action_required"),
    customer_url: Schema.String,
    instruction: Schema.String,
  }),
  scope: "reservations:read",
  readOnly: true,
  unavailableCode: "reservation_unavailable",
  run: (request: typeof input.Type) =>
    workspaceCallbackOriginConfig.pipe(
      Effect.map((origin) => ({
        status: "customer_action_required" as const,
        customer_url: new URL(
          `/${getAgentToolLocale(request)}${savedCardHandoff.path}`,
          origin
        ).href,
        instruction: savedCardHandoff.instruction,
      })),
      Effect.mapError(AgentToolError.unavailable("reservation_unavailable"))
    ),
});
