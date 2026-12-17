// The Cloud Tasks queues of one PR's on-demand preview environment, as an
// Alchemy declaration for the per-PR stack. Only offline tests apply it.
//
// Cloud Tasks queues carry no labels, so the queue inventory proves ownership
// from the PR's own state rows: each queue sits at the top level of the
// stack under its exact logical ID, at its canonical name and location, with
// exactly its topic's enqueuers and the tasks invoker's grants. Every name is
// derived from the Deskohub repository and the PR number alone; callers
// cannot pass one.

import { Queue } from "@alchemy.run/gcp/CloudTasks";
import * as IAM from "@alchemy.run/gcp/IAM";
import {
  previewCloudTasksAgent,
  type previewEnvironmentQueueTopics,
  previewQueueEnqueuerLogicalId,
  previewQueueEnqueuers,
  previewQueueInvokerGrantLogicalIds,
  previewQueueLogicalIds,
  previewQueueRetryConfigs,
  previewQueueTopics,
  previewSandboxProject,
  remainingPreviewQueues,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  declarePreviewEnvironmentAccounts,
  previewRuntimeMember,
} from "./preview-environment-accounts";

export type PreviewQueueTopic = keyof typeof previewEnvironmentQueueTopics;

/**
 * `publishing` grants each topic's runtimes enqueue access on its queue.
 * `draining` stops declaring only those grants, so the queues keep
 * delivering queued work. Publisher shutdown requires separate proof.
 * `{ publishing: topics }` keeps the enqueue grants of only the named
 * topics, so the grants can be retired one queue at a time. It names
 * known topics once each, in `previewQueueTopics` order.
 */
export type PreviewQueueMode =
  | "publishing"
  | "draining"
  | { readonly publishing: ReadonlyArray<PreviewQueueTopic> };

// Strictly canonical order also rules out repeated topics.
const PreviewQueueModeSchema = Schema.Union([
  Schema.Literals(["publishing", "draining"]),
  Schema.Struct({
    publishing: Schema.Array(Schema.Literals(previewQueueTopics)).check(
      Schema.makeFilter((topics) =>
        topics.every(
          (topic, index) =>
            index === 0 ||
            previewQueueTopics.indexOf(topic) >
              previewQueueTopics.indexOf(topics[index - 1] ?? topic)
        )
      )
    ),
  }),
]);

const decodeMode = Schema.decodeUnknownOption(PreviewQueueModeSchema, {
  onExcessProperty: "error",
});

/**
 * Reads an explicit selection's only own key once, as a data property on a
 * plain list. Inherited, accessor and extra keys, symbols included, fail.
 */
const ownSelection = (mode: PreviewQueueMode) => {
  if (mode === "publishing" || mode === "draining") return Option.some(mode);
  const own = Object.getOwnPropertyDescriptor(mode, "publishing");
  const topics = own && "value" in own ? own.value : undefined;
  return Reflect.ownKeys(mode).length === 1 &&
    Array.isArray(topics) &&
    Reflect.ownKeys(topics).length === topics.length + 1
    ? Option.some({ publishing: topics })
    : Option.none();
};

const modeTopics = (mode: PreviewQueueMode) => {
  if (mode === "publishing") return previewQueueTopics;
  if (mode === "draining") return [];
  return mode.publishing;
};

/**
 * The topics whose enqueue grants a mode keeps, decoded from a copy of the
 * caller's value before any resource is declared.
 */
export const publishingTopics = (mode: PreviewQueueMode) =>
  ownSelection(mode).pipe(
    Option.flatMap(decodeMode),
    Option.map(
      (decoded): ReadonlySet<PreviewQueueTopic> => new Set(modeTopics(decoded))
    )
  );

/** The runtimes that publish to the queues and act as the tasks invoker. */
export type PreviewQueuePublisher = "api" | "worker";

const isPublisher = (account: string): account is PreviewQueuePublisher =>
  account === "api" || account === "worker";

/** One topic's queue logical ID and enqueuers, checked against the contract. */
const topicContract = (topic: PreviewQueueTopic) => {
  const logicalId = previewQueueLogicalIds[topic];
  const enqueuers = previewQueueEnqueuers[topic];
  if (logicalId === undefined || !enqueuers.every(isPublisher)) {
    return Effect.die("The preview queue contract does not match its topics");
  }
  return Effect.succeed({
    topic,
    logicalId,
    enqueuers,
    retryConfig: previewQueueRetryConfigs[topic],
  });
};

/**
 * The canonical suffix of `previewQueueTopics` named by `remaining`, copied
 * from a plain list of data elements. Anything else, including a reordered,
 * repeated, sparse or extended list, is none.
 */
export const remainingQueueTopics = (
  remaining: ReadonlyArray<PreviewQueueTopic>
): Option.Option<ReadonlyArray<PreviewQueueTopic>> => {
  return Option.fromNullishOr(remainingPreviewQueues(remaining));
};

/**
 * Declares the retained topics' queues and the publishing topics' enqueue
 * grants, with every tasks invoker grant. Callers decode both selections.
 */
const declareQueues = Effect.fn("PreviewEnvironmentQueues.declareSelected")(
  function* (
    prNumber: number,
    publishing: ReadonlySet<PreviewQueueTopic>,
    retained: ReadonlyArray<PreviewQueueTopic>
  ) {
    const { resources, accounts } =
      yield* declarePreviewEnvironmentAccounts(prNumber);
    // Depend on the actual account resources. Never grant a different
    // identity if the provider resolves an unexpected account in this stage.
    const invoker = Output.map(accounts["tasks-invoker"].name, (name) => {
      if (
        name !==
        `projects/${previewSandboxProject}/serviceAccounts/${resources.service_accounts["tasks-invoker"]}`
      ) {
        throw new Error("Unexpected preview tasks invoker");
      }
      return name;
    });

    const topics = yield* Effect.forEach(previewQueueTopics, topicContract);
    // Every topic's enqueuers may act as the tasks invoker: api and worker.
    const publishers = [...new Set(topics.flatMap((t) => t.enqueuers))];

    const queues = yield* Effect.forEach(
      topics.filter(({ topic }) => retained.includes(topic)),
      (contract) =>
        Queue(contract.logicalId, {
          queueId: resources.queues[contract.topic],
          location: resources.region,
          retryConfig: { ...contract.retryConfig },
        }).pipe(Effect.map((queue) => ({ ...contract, queue })))
    );

    // The invoker's grants stay while draining, and after the last queue is
    // deleted: queued tasks still need Cloud Tasks to mint the invoker's
    // tokens.
    yield* IAM.Member(previewQueueInvokerGrantLogicalIds.tokenCreator, {
      kind: "iam.serviceAccount",
      name: invoker,
      role: "roles/iam.serviceAccountTokenCreator",
      member: previewCloudTasksAgent,
    });
    for (const publisher of publishers) {
      yield* IAM.Member(previewQueueInvokerGrantLogicalIds.actAs[publisher], {
        kind: "iam.serviceAccount",
        name: invoker,
        role: "roles/iam.serviceAccountUser",
        member: previewRuntimeMember(resources, accounts, publisher),
      });
    }

    for (const { topic, logicalId, enqueuers, queue } of queues) {
      if (!publishing.has(topic)) continue;
      for (const enqueuer of enqueuers) {
        yield* IAM.Member(previewQueueEnqueuerLogicalId(logicalId, enqueuer), {
          kind: "cloudtasks.queue",
          name: Output.map(queue.name, (name) => {
            if (
              name !==
              `projects/${previewSandboxProject}/locations/${resources.region}/queues/${resources.queues[topic]}`
            ) {
              throw new Error("Unexpected preview queue");
            }
            return name;
          }),
          role: "roles/cloudtasks.enqueuer",
          member: previewRuntimeMember(resources, accounts, enqueuer),
        });
      }
    }
    return {
      resources,
      accounts,
      queues: Object.fromEntries(
        queues.map(({ topic, queue }) => [topic, queue])
      ),
    };
  },
  adopt(false)
);

/**
 * Declares one PR's queues, at the top level of the per-PR stack. The stage
 * must be exactly that PR's environment ID, so one PR's state never records
 * another's queues. No queue or grant is ever adopted, even under an
 * ambient adopt policy such as `--adopt`.
 */
export const declarePreviewEnvironmentQueues = Effect.fn(
  "PreviewEnvironmentQueues.declare"
)(function* ({
  prNumber,
  mode,
}: {
  readonly prNumber: number;
  readonly mode: PreviewQueueMode;
}) {
  const publishing = yield* Option.match(publishingTopics(mode), {
    onNone: () => Effect.die("Unknown preview queue mode"),
    onSome: Effect.succeed,
  });
  return yield* declareQueues(prNumber, publishing, previewQueueTopics);
}, adopt(false));

const noPublishers: ReadonlySet<PreviewQueueTopic> = new Set();

/**
 * Declares the same queues as `declarePreviewEnvironmentQueues` while
 * draining, without the queues already drained and deleted. `remaining` must
 * be a suffix of `previewQueueTopics`, in its order: the controller deletes
 * one drained queue at a time from the front. Anything else refuses before
 * any resource is declared. Nothing is ever adopted.
 */
export const declarePreviewEnvironmentQueuesAfterDrain = Effect.fn(
  "PreviewEnvironmentQueues.declareAfterDrain"
)(function* ({
  prNumber,
  remaining,
}: {
  readonly prNumber: number;
  readonly remaining: ReadonlyArray<PreviewQueueTopic>;
}) {
  const retained = yield* Option.match(remainingQueueTopics(remaining), {
    onNone: () => Effect.die("Invalid remaining preview queues"),
    onSome: Effect.succeed,
  });
  return yield* declareQueues(prNumber, noPublishers, retained);
}, adopt(false));
