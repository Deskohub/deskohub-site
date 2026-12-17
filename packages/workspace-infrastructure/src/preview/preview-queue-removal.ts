// Alchemy retires one queue after the API and every enqueue grant are gone.
// Never let the stock provider suppress a missing queue or retry a delete.
// It supplies only the diff for survivors. The selected queue's deletion
// requires a separate, one-use authorization under this stage's lease.
import { isDeepStrictEqual } from "node:util";
import { Queue, QueueProvider } from "@alchemy.run/gcp/CloudTasks";
import * as IAM from "@alchemy.run/gcp/IAM";
import {
  previewQueueLogicalIds,
  previewQueueRetryConfigs,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  blockedFetch,
  foundationProvidersWith,
  previewStack,
} from "./preview-environment-deploy";
import {
  type PreviewQueueTopic,
  remainingQueueTopics,
} from "./preview-environment-queues";
import { declareAfterPreviewDrain } from "./preview-environment-services";
import {
  type PreviewEnvironmentTarget,
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import {
  onlyRetainedResources,
  runPreviewDeploy,
} from "./preview-first-deploy";
import { previewFoundationQueues } from "./preview-foundation-queues";
import {
  makePreviewQueueRemovalState,
  type PreviewGrantRetirementChecks,
  type PreviewQueueRemovalStateOptions,
  postDrainLogicalIds,
} from "./preview-grant-retirement-state";
import { decodeNotFound, previewProviderHttp } from "./preview-provider-http";
import { drainingResources, serviceProviders } from "./preview-service-deploy";

interface QueueRemoval
  extends Omit<PreviewQueueRemovalStateOptions, "prNumber"> {
  readonly bindings: PreviewServiceBindings;
  readonly policyEtag: string;
  readonly remove: (
    desired: PreviewEnvironmentTarget["desired"],
    topic: PreviewQueueTopic,
    owned: () => Promise<boolean>
  ) => Promise<boolean>;
}
type QueueDelete = Provider.ProviderService<Queue>["delete"];
const refused = () => Effect.die("Preview queue removal refused");

const queueOnly = (remove: QueueDelete) =>
  foundationProvidersWith(
    IAM.MemberProvider(),
    Provider.effect(
      Queue,
      Effect.gen(function* () {
        const queue = yield* Queue.Provider;
        return { ...queue, read: refused, reconcile: refused, delete: remove };
      })
    ).pipe(Layer.provide(QueueProvider()))
  );

const queueContract = (
  target: PreviewEnvironmentTarget,
  topic: PreviewQueueTopic
) => {
  const { resources } = target.desired;
  const id = previewQueueLogicalIds[topic];
  const contract = previewFoundationQueues(Number(resources.pr_number)).find(
    (item) => item.logicalId === id
  );
  if (!contract) return;
  const queueId = resources.queues[topic];
  const { region: location, project } = resources;
  const props = {
    queueId,
    location,
    retryConfig: previewQueueRetryConfigs[topic],
  };
  const decode = Schema.decodeUnknownOption(
    Schema.Record(Schema.String, Schema.Unknown)
  );
  const matches = (
    value: Plan.Delete["state"]["attr"] | Queue["Attributes"]
  ) => {
    const fields = decode(value);
    if (Option.isNone(fields)) return false;
    const {
      queueId: queue,
      location: region,
      project: owner,
      ...observed
    } = fields.value;
    return (
      queue === queueId &&
      region === location &&
      owner === project &&
      contract.identity(JSON.stringify(observed)) === contract.body.name
    );
  };
  return { id, props, matches, readUrl: contract.readUrl };
};
type QueueContract = NonNullable<ReturnType<typeof queueContract>>;

const selectedQueue = (item: Plan.Delete, expected: QueueContract) =>
  item.action === "delete" &&
  item.downstream.length === 0 &&
  item.bindings.length === 0 &&
  item.resource.LogicalId === expected.id &&
  item.resource.FQN === expected.id &&
  item.resource.Type === Queue.Type &&
  item.state.status === "created" &&
  isDeepStrictEqual(item.state.props, expected.props) &&
  expected.matches(item.state.attr);

const queuePlan = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  remaining: ReadonlyArray<PreviewQueueTopic>,
  contract: QueueContract
) => {
  const retained = new Set(postDrainLogicalIds(remaining));
  const resources = Object.fromEntries(
    Object.entries(drainingResources).filter(([id]) => retained.has(id))
  );
  const item = plan.deletions[contract.id];
  return (
    Object.keys(resources).length === retained.size &&
    onlyRetainedResources(plan, stack, resources, 1) &&
    !!item &&
    selectedQueue(item, contract)
  );
};

const matchesCall = (
  call: Parameters<QueueDelete>[0],
  contract: QueueContract
) =>
  call.force === undefined &&
  call.id === contract.id &&
  call.fqn === contract.id &&
  call.bindings.length === 0 &&
  isDeepStrictEqual(call.olds, contract.props) &&
  contract.matches(call.output);

const deleteOnce = (
  contract: QueueContract,
  state: PreviewGrantRetirementChecks,
  remove: (held: () => Promise<boolean>) => Promise<boolean>,
  absent: Effect.Effect<boolean>
): QueueDelete => {
  let attempted = false;
  return Effect.fn("PreviewQueueRemoval.remove")(function* (
    call: Parameters<QueueDelete>[0]
  ) {
    if (attempted || !matchesCall(call, contract)) return yield* refused();
    attempted = true;
    const run = Effect.runPromiseExitWith(yield* Effect.context());
    const held = async () => {
      const check = await run(state.ownsRemoval());
      return Exit.isSuccess(check) && check.value;
    };
    if (!(yield* state.ownsRemoval())) return yield* refused();
    const gone = yield* Effect.promise(() => remove(held));
    if (gone !== true || !(yield* absent) || !(yield* state.confirmRemoval()))
      return yield* refused();
  }, Effect.orDie);
};

const queueToRemove = Effect.fn("SelectPreviewQueue")(function* ({
  bindings,
  remaining,
  policyEtag,
  remove,
}: QueueRemoval) {
  const topics = Option.getOrUndefined(remainingQueueTopics(remaining));
  if (!topics || !isIamPolicyEtag(policyEtag) || !(remove instanceof Function))
    return;
  const topic = topics[0];
  if (!topic) return;
  const saved = structuredClone(bindings);
  const target = yield* previewEnvironmentTarget(saved);
  if (target.databaseVersion !== "1") return;
  const contract = queueContract(target, topic);
  if (!contract) return;
  return { saved, topics, topic, target, contract };
});

const retire = Effect.fn("RemovePreviewQueue")(function* (input: QueueRemoval) {
  const copy = { ...input };
  const { generations, accessToken, request, remove: withdraw } = copy;
  const selected = yield* queueToRemove(copy);
  if (!selected) return;
  const { saved, topics, topic, target, contract } = selected;
  const prNumber = Number(target.desired.resources.pr_number);
  const stack = previewStack(prNumber);
  const survivors = topics.slice(1);
  const state = yield* makePreviewQueueRemovalState({
    prNumber,
    accessToken,
    request,
    generations,
    remaining: topics,
  });
  const http = previewProviderHttp(
    { prNumber, accessToken, request },
    () => "Queue removal not confirmed"
  );
  if (!http) return;
  // A positive callback alone cannot let the store forget a queue. Independently
  // check its absence after the conditional dispatch has returned.
  const remove = deleteOnce(
    contract,
    state,
    (held) => withdraw(target.desired, topic, held),
    http.exchange("GET", contract.readUrl).pipe(
      Effect.map(
        ({ status, text }) =>
          status === 404 && Option.isSome(decodeNotFound(text))
      ),
      Effect.orDie
    )
  );
  const applied = yield* Effect.gen(function* () {
    yield* declareAfterPreviewDrain(saved, survivors);
    const plan = yield* Plan.make(stack);
    if (!queuePlan(plan, stack, survivors, contract)) return false;
    yield* apply(plan);
    return true;
  }).pipe(
    Effect.provideService(State, Effect.succeed(state)),
    Effect.provide(serviceProviders(accessToken, queueOnly(remove))),
    GcpRetry.none,
    Effect.provideService(FetchHttpClient.Fetch, blockedFetch),
    Effect.provideService(Stage, stack.stage),
    Effect.provideService(Stack, stack)
  );
  if (!applied) return;
  const final = state.confirmed();
  return final ? Object.freeze({ generations: final }) : undefined;
});

export const applyQueueRemovalPlan = (input: QueueRemoval) =>
  runPreviewDeploy(retire(input));
