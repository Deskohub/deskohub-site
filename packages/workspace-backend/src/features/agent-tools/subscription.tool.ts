import type { CustomerUnlimitedAutoRenewal } from "@deskohub/workspace-customer-api";
import { customerPassesAgentScope } from "@deskohub/workspace-domain/features/account/agent-scopes";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { offersUnlimitedAutoRenewal } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import {
  type SubscriptionAdapter,
  subscriptionHandoffs,
  subscriptionOperations,
} from "@deskohub/workspace-ports";
import { Effect, Schema } from "effect";
import { workspaceCallbackOriginConfig } from "../../shared/deployment/workspace-url.config";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "../passes/backend/cowork-unlimited-auto-renewal-release-gate";
import { CustomerPasses } from "../passes/backend/customer-passes.service";
import {
  agentToolLocaleField,
  defineSignedInAgentTool,
  getAgentToolLocale,
} from "./agent-tool";
import { requireAgentPassesOpen } from "./pass-funding";

const input = Schema.Struct({
  operation: Schema.Literals(subscriptionOperations),
  locale: agentToolLocaleField,
});

type Request = typeof input.Type;

const accountHandoff = (request: Request) =>
  Effect.map(workspaceCallbackOriginConfig, (origin) => {
    const { path, instruction } = subscriptionHandoffs[request.operation];
    return {
      status: "customer_action_required" as const,
      customer_url: new URL(`/${getAgentToolLocale(request)}${path}`, origin)
        .href,
      instruction,
    };
  });

const start = (request: Request) =>
  requireAgentPassesOpen.pipe(
    Effect.andThen(CoworkUnlimitedAutoRenewalReleaseGate.isOpen),
    Effect.filterOrFail(
      (enabled) =>
        offersUnlimitedAutoRenewal(getAgentToolLocale(request), enabled),
      AgentToolError.passesUnavailable
    ),
    Effect.andThen(() => accountHandoff(request))
  );

const stopReason = ({ reason, failure }: CustomerUnlimitedAutoRenewal) => {
  const stopped = reason ?? failure;
  return stopped && { stop_reason: stopped };
};

// Only disclose the state of memberships the verified customer owns.
// Provider identifiers, billing records and payment credentials stay private.
const status = (request: Request) =>
  Effect.all({
    handoff: accountHandoff(request),
    memberships: Effect.flatMap(CustomerPasses, (passes) =>
      passes.listAutoRenewals()
    ),
  }).pipe(
    Effect.map(({ handoff, memberships }) => ({
      ...handoff,
      renewals: memberships.renewals.map((renewal) => ({
        pass_id: renewal.orderId,
        status: renewal.status,
        ...(renewal.nextRenewalOn && {
          next_renewal_on: renewal.nextRenewalOn,
        }),
        ...(renewal.inProgress && { in_progress: true }),
        ...stopReason(renewal),
      })),
    }))
  );

// Closing enrollment must never prevent an existing customer from stopping renewal.
export const subscriptionActions = {
  start,
  status,
  cancelRenewal: accountHandoff,
  changeCard: accountHandoff,
} satisfies SubscriptionAdapter<typeof start | typeof status>;

export const openSubscriptionTool = defineSignedInAgentTool({
  name: "open_subscription",
  title: "Open Deskohub Workspace Unlimited automatic renewal",
  description:
    "Use status to read the customer’s renewal states. Give the signed-in customer the returned link and instructions to review or manage Unlimited renewal personally. Opening the link does not enroll, cancel or change a card. Never report that the operation succeeded based on this link.",
  input,
  output: Schema.Struct({
    status: Schema.Literal("customer_action_required"),
    customer_url: Schema.String,
    instruction: Schema.String,
    renewals: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          pass_id: Schema.String,
          status: Schema.Literals(["pending", "cancelled"]),
          next_renewal_on: Schema.optionalKey(Schema.String),
          in_progress: Schema.optionalKey(Schema.Boolean),
          stop_reason: Schema.optionalKey(
            Schema.Literals([
              "customer",
              "replaced",
              "payment-failed",
              "not-renewed",
            ])
          ),
        })
      )
    ),
  }),
  scope: customerPassesAgentScope,
  readOnly: true,
  unavailableCode: "passes_unavailable",
  run: Effect.fn("agentTools.openSubscription")(function* (request: Request) {
    return yield* subscriptionActions[request.operation](request);
  }, Effect.mapError(AgentToolError.passesUnavailable)),
});
