// Retire the deployment identity, API invocation, or a single queue's
// producers in order. Alchemy can schedule its IAM.Member deletes in parallel. Each
// one first records "deleting", then waits for the same conditional policy
// change. No other provider request is permitted during this apply.
import * as IAM from "@alchemy.run/gcp/IAM";
import {
  previewAdmissionGrants,
  previewFrontendGrantProps,
  previewPublishingGrants,
  previewQueueGrantProps,
  previewServiceGrantProps,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Option from "effect/Option";
import {
  blockedFetch,
  previewStack,
  resourcesOfType,
} from "./preview-environment-deploy";
import {
  type PreviewQueueTopic,
  publishingTopics,
} from "./preview-environment-queues";
import { declareClosingPreviewServices } from "./preview-environment-services";
import {
  type PreviewEnvironmentTarget,
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import { runPreviewDeploy } from "./preview-first-deploy";
import type { PreviewRetirementAction } from "./preview-grant-retirement-state";
import type { PreviewIamRevocationInput } from "./preview-iam-revocation";
import {
  revokePreviewAdmission,
  revokePreviewQueueGrants,
} from "./preview-iam-revocation";
import {
  exactMemberDeletes,
  type PolicyGrants,
  retirementProviders,
  retireTogether,
} from "./preview-member-retirement";
import {
  initialRetirementRows,
  type RetirementRows,
  updatedRetirementRows,
} from "./preview-retirement-rows";
import { drainingResources, serviceProviders } from "./preview-service-deploy";

interface RetirementInput extends Omit<PreviewIamRevocationInput, "prNumber"> {
  readonly action: PreviewRetirementAction;
  readonly bindings: PreviewServiceBindings;
  readonly generations: Readonly<Record<string, string>>;
  readonly publishing: ReadonlyArray<PreviewQueueTopic>;
}

const queueMembers = (
  target: PreviewEnvironmentTarget,
  topic: PreviewQueueTopic
): PolicyGrants =>
  new Map(
    previewPublishingGrants
      .filter((grant) => grant.topic === topic)
      .map(({ logicalId, account }) => [
        logicalId,
        previewQueueGrantProps(target.desired.resources, topic, account),
      ])
  );

const selectedGrants = (
  target: PreviewEnvironmentTarget,
  action: PreviewRetirementAction,
  topic: PreviewQueueTopic
): PolicyGrants => {
  if (action === "queue") return queueMembers(target, topic);
  const props =
    action === "frontend"
      ? previewFrontendGrantProps(target.desired.resources, target.deploymentId)
      : previewServiceGrantProps(target.desired.resources, "api");
  return new Map([[previewAdmissionGrants[action].logicalId, props]]);
};

interface PolicyRemoval extends PreviewIamRevocationInput {
  readonly action: PreviewRetirementAction;
  readonly deploymentId: string;
  readonly topic: PreviewQueueTopic;
}

const revokeSelected = ({
  action,
  deploymentId,
  topic,
  ...scope
}: PolicyRemoval) =>
  action === "queue"
    ? revokePreviewQueueGrants({ ...scope, topic })
    : revokePreviewAdmission({ ...scope, deploymentId, grant: action });

const onlySelectedGrants = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  remaining: ReadonlyArray<PreviewQueueTopic>,
  action: PreviewRetirementAction,
  members: PolicyGrants,
  rows: RetirementRows
) => {
  const retained = previewPublishingGrants
    .filter(({ topic }) => remaining.includes(topic))
    .map(({ logicalId }) => logicalId);
  const resources = {
    ...Object.fromEntries(
      Object.entries(drainingResources).filter(
        ([id]) =>
          id !== previewAdmissionGrants.frontend.logicalId &&
          (action === "frontend" || id !== previewAdmissionGrants.api.logicalId)
      )
    ),
    ...resourcesOfType(retained, IAM.Member.Type),
  };
  return (
    rows.retained(plan, stack, resources, members.size) &&
    exactMemberDeletes(plan, members)
  );
};

const retirementTopics = (
  publishing: ReadonlyArray<PreviewQueueTopic>,
  action: PreviewRetirementAction
) => {
  const selection = publishingTopics({ publishing });
  if (Option.isNone(selection)) return;
  const topics = Array.from(selection.value);
  const [topic] = topics;
  if (!topic) return;
  return {
    topics,
    topic,
    remaining: action === "queue" ? topics.slice(1) : topics,
  };
};

const retire = Effect.fn("RetirePreviewGrants")(function* (
  {
    action,
    bindings,
    generations,
    publishing,
    policyEtag,
    accessToken,
    request,
    authorize,
  }: RetirementInput,
  rows: RetirementRows
) {
  const selection = retirementTopics(publishing, action);
  if (
    !selection ||
    !(authorize instanceof Function) ||
    !isIamPolicyEtag(policyEtag)
  )
    return;
  const { topics, topic, remaining } = selection;
  const saved = structuredClone(bindings);
  const target = yield* previewEnvironmentTarget(saved);
  if (target.databaseVersion !== "1") return;
  const prNumber = Number(target.desired.resources.pr_number);
  const stack = previewStack(prNumber);
  const scope = { prNumber, accessToken, request };
  const state = yield* rows.grant({
    ...scope,
    generations,
    action,
    publishing: topics,
  });
  const members = selectedGrants(target, action, topic);
  const removal = yield* retireTogether(members, state, (held) =>
    revokeSelected({
      ...scope,
      action,
      deploymentId: target.deploymentId,
      topic,
      policyEtag,
      authorize: async () => (await authorize()) === true && held(),
    })
  );
  const applied = yield* Effect.gen(function* () {
    yield* declareClosingPreviewServices(
      saved,
      { publishing: remaining },
      action === "frontend" ? "frontend-withdrawn" : "api-closed"
    );
    const plan = yield* Plan.make(stack);
    if (!onlySelectedGrants(plan, stack, remaining, action, members, rows))
      return false;
    yield* apply(plan);
    return true;
  }).pipe(
    Effect.provideService(State, Effect.succeed(removal.guarded)),
    Effect.provide(
      serviceProviders(accessToken, retirementProviders(removal.remove))
    ),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, blockedFetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
  if (!applied) return;
  const result = yield* state.verifiedGenerations;
  const etag = removal.policyEtag();
  return result && etag
    ? Object.freeze({ generations: result, policyEtag: etag })
    : undefined;
});

export const applyGrantRetirement = (input: RetirementInput) =>
  runPreviewDeploy(retire(input, initialRetirementRows));

export const applyUpdatedGrantRetirement = (input: RetirementInput) =>
  runPreviewDeploy(retire(input, updatedRetirementRows));
