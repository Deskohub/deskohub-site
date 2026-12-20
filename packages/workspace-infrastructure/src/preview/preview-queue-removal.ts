// Alchemy retires one queue after the API and every enqueue grant are gone.
// Never let the stock provider suppress a missing queue or retry a delete.
// It supplies only the diff for survivors. The selected queue's deletion
// requires a separate, one-use authorization under this stage's lease.
import { Queue, QueueProvider } from "@alchemy.run/gcp/CloudTasks";
import * as IAM from "@alchemy.run/gcp/IAM";
import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as GcpRetry from "@distilled.cloud/gcp/Retry";
import { apply } from "alchemy/Apply";
import * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import { Stack, type StackSpec } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
  initialDatabaseVersion,
  type PreviewEnvironmentTarget,
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";
import { runPreviewDeploy } from "./preview-first-deploy";
import { previewQueueStateContract } from "./preview-foundation-queues";
import {
  type PreviewQueueRemovalStateOptions,
  postDrainLogicalIds,
} from "./preview-grant-retirement-state";
import { removeOnce, selectedLeaf } from "./preview-leaf-retirement";
import { decodeNotFound, previewProviderHttp } from "./preview-provider-http";
import {
  initialRetirementRows,
  type RetirementRows,
  updatedRetirementRows,
} from "./preview-retirement-rows";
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

const queueLeaf = (
  target: PreviewEnvironmentTarget,
  topic: PreviewQueueTopic
) => {
  const queue = previewQueueStateContract(target.desired.resources, topic);
  return {
    ...queue,
    type: Queue.Type,
    attributes: queue.matches,
  };
};
type QueueContract = ReturnType<typeof queueLeaf>;

const queuePlan = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  remaining: ReadonlyArray<PreviewQueueTopic>,
  contract: QueueContract,
  rows: RetirementRows
) => {
  const retained = new Set(postDrainLogicalIds(remaining));
  const resources = Object.fromEntries(
    Object.entries(drainingResources).filter(([id]) => retained.has(id))
  );
  const item = plan.deletions[contract.id];
  return (
    Object.keys(resources).length === retained.size &&
    rows.retained(plan, stack, resources, 1) &&
    !!item &&
    selectedLeaf(item, contract)
  );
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
  if (target.databaseVersion !== initialDatabaseVersion) return;
  const contract = queueLeaf(target, topic);
  return { saved, topics, topic, target, contract };
});

const retire = Effect.fn("RemovePreviewQueue")(function* (
  input: QueueRemoval,
  rows: RetirementRows
) {
  const copy = { ...input };
  const { generations, accessToken, request, remove: withdraw } = copy;
  const selected = yield* queueToRemove(copy);
  if (!selected) return;
  const { saved, topics, topic, target, contract } = selected;
  const prNumber = Number(target.desired.resources.pr_number);
  const stack = previewStack(prNumber);
  const survivors = topics.slice(1);
  const state = yield* rows.queue({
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
  const remove = removeOnce(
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
    if (!queuePlan(plan, stack, survivors, contract, rows)) return false;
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
  const final = yield* state.verifiedGenerations;
  return final ? Object.freeze({ generations: final }) : undefined;
});

export const applyQueueRemovalPlan = (input: QueueRemoval) =>
  runPreviewDeploy(retire(input, initialRetirementRows));

export const applyUpdatedQueueRemoval = (input: QueueRemoval) =>
  runPreviewDeploy(retire(input, updatedRetirementRows));
