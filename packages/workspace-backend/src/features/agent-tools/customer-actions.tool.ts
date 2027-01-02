import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { entryPackTerms } from "@deskohub/workspace-domain/features/passes/entry-pack-terms";
import {
  accountHandoffs,
  type BrowserAction,
  bindActions,
  bookingHandoffs,
  passHandoffs,
  publicHandoffs,
} from "@deskohub/workspace-ports";
import { Effect, Schema } from "effect";
import { workspaceCallbackOriginConfig } from "../../shared/deployment/workspace-url.config";
import {
  agentToolLocaleField,
  defineAgentTool,
  defineSignedInAgentTool,
  getAgentToolLocale,
} from "./agent-tool";

const output = Schema.Struct({
  status: Schema.Literal("customer_action_required"),
  customer_url: Schema.String,
  instruction: Schema.String,
});

const { passes } = passHandoffs;

// Only static destinations and guidance cross the boundary. The website authenticates
// the customer independently and checks availability before any action.
export const customerActions = bindActions(
  {
    ...publicHandoffs,
    ...accountHandoffs,
    ...bookingHandoffs,
    passes: {
      ...passes,
      buyPack: {
        ...passes.buyPack,
        instruction: `${passes.buyPack.instruction} ${entryPackTerms}`,
      },
    },
  },
  (capability, operation, { scope, path, instruction }) => ({
    scope,
    name: `${capability}.${operation}`,
    open: (locale: ReturnType<typeof getAgentToolLocale>) =>
      Effect.map(workspaceCallbackOriginConfig, (origin) => ({
        status: "customer_action_required" as const,
        customer_url: new URL(
          path.startsWith("/app/") ? path : `/${locale}${path}`,
          origin
        ).href,
        instruction,
      })).pipe(
        Effect.mapError(AgentToolError.unavailable("offerings_unavailable"))
      ),
  })
);

function actionTool(
  name: string,
  title: string,
  scope: BrowserAction["scope"]
) {
  const actions = Object.values(customerActions)
    .flatMap((group) => Object.values(group))
    .filter((action) => action.scope === scope);
  const byName = new Map(actions.map((action) => [action.name, action]));
  const input = Schema.Struct({
    operation: Schema.Literals([...byName.keys()]),
    locale: agentToolLocaleField,
  });
  const definition = {
    name,
    title: `Open Deskohub Workspace ${title}`,
    description: `Return a link and instructions for ${title}. Give both to the customer. This does not read their data or perform the action. Never ask for private links, credentials or codes. Never infer success.`,
    readOnly: true,
    input,
    output,
    unavailableCode: "offerings_unavailable" as const,
    run: (request: typeof input.Type) =>
      byName.get(request.operation)?.open(getAgentToolLocale(request)) ??
      Effect.fail(AgentToolError.invalidInput("operation")),
  };
  return scope === "navigation"
    ? defineAgentTool({ ...definition, access: "public" })
    : defineSignedInAgentTool({ ...definition, scope });
}

// Keep protocol permissions exhaustive even when a new class of actions is introduced.
const toolsByScope = {
  navigation: actionTool(
    "open_account_action",
    "account settings and public resources",
    "navigation"
  ),
  "reservations:read": actionTool(
    "open_reservation_action",
    "existing reservations",
    "reservations:read"
  ),
  "reservations:create": actionTool(
    "open_booking_action",
    "bookings and reservation changes",
    "reservations:create"
  ),
  "passes:manage": actionTool(
    "open_pass_action",
    "passes and gifts",
    "passes:manage"
  ),
} satisfies Record<BrowserAction["scope"], ReturnType<typeof actionTool>>;
const { "passes:manage": openPassActionTool, ...generalTools } = toolsByScope;

export { generalTools as customerActionTools, openPassActionTool };
