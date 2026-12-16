// Retire the deployment identity, API invocation, or a single queue's
// producers in order. Alchemy can schedule its IAM.Member deletes in parallel. Each
// one first records "deleting", then waits for the same conditional policy
// change. No other provider request is permitted during this apply.
import { isDeepStrictEqual } from "node:util";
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
import * as Provider from "alchemy/Provider";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State, type StateService } from "alchemy/State";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  foundationProvidersWith,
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
import {
  onlyRetainedResources,
  runPreviewDeploy,
} from "./preview-first-deploy";
import {
  makePreviewGrantRetirementState,
  type PreviewGrantRetirementChecks,
  type PreviewRetirementAction,
} from "./preview-grant-retirement-state";
import type { PreviewIamRevocationInput } from "./preview-iam-revocation";
import {
  revokePreviewAdmission,
  revokePreviewQueueGrants,
} from "./preview-iam-revocation";
import { drainingResources, serviceProviders } from "./preview-service-deploy";

interface RetirementInput extends Omit<PreviewIamRevocationInput, "prNumber"> {
  readonly action: PreviewRetirementAction;
  readonly bindings: PreviewServiceBindings;
  readonly generations: Readonly<Record<string, string>>;
  readonly publishing: ReadonlyArray<PreviewQueueTopic>;
}

type PolicyGrants = ReadonlyMap<string, IAM.MemberProps>;
const refused = () => Effect.die("Preview grant retirement refused");

const blockedFetch = Object.assign(
  async () => {
    throw new Error("Unplanned preview request");
  },
  { preconnect: () => undefined }
);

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

const retiringMember = (
  item: Plan.Delete,
  id: string,
  grant: IAM.MemberProps
) => {
  const { resource, state } = item;
  return (
    resource.LogicalId === id &&
    resource.FQN === id &&
    resource.Type === IAM.Member.Type &&
    state.status === "created" &&
    state.adoptionBlocked === undefined &&
    !state.propsIncomplete &&
    isDeepStrictEqual(state.props, grant) &&
    isDeepStrictEqual(state.attr, grant)
  );
};

const onlySelectedGrants = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  remaining: ReadonlyArray<PreviewQueueTopic>,
  action: PreviewRetirementAction,
  members: PolicyGrants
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
  if (!onlyRetainedResources(plan, stack, resources, members.size))
    return false;
  for (const [id, grant] of members) {
    const item = plan.deletions[id];
    if (
      item?.action !== "delete" ||
      item.downstream.length !== 0 ||
      item.bindings.length !== 0 ||
      !retiringMember(item, id, grant)
    )
      return false;
  }
  return true;
};

type MemberDelete = Provider.ProviderService<IAM.Member>["delete"];

const matchesMember = (
  call: Parameters<MemberDelete>[0],
  member: IAM.MemberProps | undefined
) =>
  member !== undefined &&
  call.force === undefined &&
  call.id === call.fqn &&
  call.bindings.length === 0 &&
  isDeepStrictEqual(call.olds, member) &&
  isDeepStrictEqual(call.output, member);

// Keep the provider's original diff for the retained rows, but never let it
// retry a conflict, remove a single producer or treat a missing queue as gone.
const retirementProviders = (remove: MemberDelete) =>
  foundationProvidersWith(
    Provider.effect(
      IAM.Member,
      Effect.gen(function* () {
        const member = yield* IAM.Member.Provider;
        return { ...member, read: refused, reconcile: refused, delete: remove };
      })
    ).pipe(Layer.provide(IAM.MemberProvider()))
  );

const retireTogether = Effect.fn("PreviewGrantRetirement.members")(function* (
  members: PolicyGrants,
  state: PreviewGrantRetirementChecks & StateService,
  input: PolicyRemoval
) {
  const pending = new Map(members);
  const ready = yield* Deferred.make<boolean>();
  // A sibling may fail to record its deletion marker and never reach the
  // provider. Wake every waiter and keep the decision final on that path.
  const cancel = () => Deferred.succeed(ready, false);
  const guarded: StateService = {
    ...state,
    set: (request) => state.set(request).pipe(Effect.onError(cancel)),
  };
  const run = Effect.runPromiseExitWith(yield* Effect.context());
  let confirmed: string | undefined;
  const revoke = yield* Effect.cached(
    Effect.gen(function* () {
      if (!(yield* state.ownsRemoval())) return yield* refused();
      const policyEtag = yield* Effect.promise(() =>
        revokeSelected({
          ...input,
          authorize: async () => {
            if ((await input.authorize()) !== true) return false;
            const held = await run(state.ownsRemoval());
            return Exit.isSuccess(held) && held.value;
          },
        })
      );
      if (!policyEtag || !(yield* state.confirmRemoval()))
        return yield* refused();
      confirmed = policyEtag;
    }).pipe(Effect.orDie)
  );
  const remove: MemberDelete = Effect.fn("PreviewGrantRetirement.remove")(
    function* (call: Parameters<MemberDelete>[0]) {
      if (!matchesMember(call, pending.get(call.id))) return yield* refused();
      pending.delete(call.id);
      if (pending.size === 0) yield* Deferred.succeed(ready, true);
      const allMarked = yield* Deferred.await(ready).pipe(
        Effect.timeout("30 seconds"),
        Effect.orDie
      );
      if (!allMarked) return yield* refused();
      yield* revoke;
    },
    Effect.onError(cancel)
  );
  return { guarded, remove, policyEtag: () => confirmed };
});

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

const retire = Effect.fn("RetirePreviewGrants")(function* ({
  action,
  bindings,
  generations,
  publishing,
  policyEtag,
  accessToken,
  request,
  authorize,
}: RetirementInput) {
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
  const state = yield* makePreviewGrantRetirementState({
    ...scope,
    generations,
    action,
    publishing: topics,
  });
  const members = selectedGrants(target, action, topic);
  const removal = yield* retireTogether(members, state, {
    ...scope,
    action,
    deploymentId: target.deploymentId,
    topic,
    policyEtag,
    authorize,
  });
  const applied = yield* Effect.gen(function* () {
    yield* declareClosingPreviewServices(
      saved,
      { publishing: remaining },
      action === "frontend" ? "frontend-withdrawn" : "api-closed"
    );
    const plan = yield* Plan.make(stack);
    if (!onlySelectedGrants(plan, stack, remaining, action, members))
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
  const rows = state.confirmed();
  const etag = removal.policyEtag();
  return rows && etag
    ? Object.freeze({ generations: rows, policyEtag: etag })
    : undefined;
});

export const applyGrantRetirement = (input: RetirementInput) =>
  runPreviewDeploy(retire(input));
