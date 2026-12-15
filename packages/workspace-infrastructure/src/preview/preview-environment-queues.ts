// The Cloud Tasks queues of one PR's on-demand preview environment, as an
// Alchemy declaration for the per-PR stack. Nothing deploys it yet.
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
  previewEnvironmentQueueTopics,
  previewEnvironmentResources,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueRetryConfigs,
  previewSandboxProject,
  previewSandboxProjectNumber,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";

/** Per-PR environments exist for the Deskohub repository alone. */
const deskohubRepositoryId = 1015951989;

export type PreviewQueueTopic = keyof typeof previewEnvironmentQueueTopics;

/**
 * `publishing` grants each topic's runtimes enqueue access on its queue.
 * `draining` stops declaring only those grants, so the queues keep
 * delivering queued work. Publisher shutdown requires separate proof.
 */
export type PreviewQueueMode = "publishing" | "draining";

const isTopic = (topic: string): topic is PreviewQueueTopic =>
  Object.hasOwn(previewEnvironmentQueueTopics, topic);

export const previewQueueTopicList = Object.keys(
  previewEnvironmentQueueTopics
).filter(isTopic);

const publisherIds = { api: "Api", worker: "Worker" } as const;

/** The runtimes that publish to the queues and act as the tasks invoker. */
export type PreviewQueuePublisher = keyof typeof publisherIds;

const isPublisher = (account: string): account is PreviewQueuePublisher =>
  Object.hasOwn(publisherIds, account);

/** Logical IDs of the grants on the environment's tasks invoker. */
const previewQueueInvokerGrantLogicalIds = {
  tokenCreator: "PreviewEnvironmentTasksInvokerTokenCreator",
  actAs: {
    api: "PreviewEnvironmentTasksInvokerActAsApi",
    worker: "PreviewEnvironmentTasksInvokerActAsWorker",
  },
} as const satisfies {
  tokenCreator: string;
  actAs: Record<PreviewQueuePublisher, string>;
};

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

/** Logical ID of one runtime's enqueue grant on the queue `logicalId`. */
const previewQueueEnqueuerLogicalId = (
  logicalId: string,
  enqueuer: PreviewQueuePublisher
) => `${logicalId}Enqueuer${publisherIds[enqueuer]}`;

const cloudTasksServiceAgent = `serviceAccount:service-${previewSandboxProjectNumber}@gcp-sa-cloudtasks.iam.gserviceaccount.com`;

/**
 * Declares one PR's queues, at the top level of the per-PR stack. The stage
 * must be exactly that PR's environment ID, so one PR's state never records
 * another's queues.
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
  if (mode !== "publishing" && mode !== "draining") {
    return yield* Effect.die("Unknown preview queue mode");
  }
  const resources = yield* Effect.try(() =>
    previewEnvironmentResources({
      repositoryId: deskohubRepositoryId,
      prNumber,
    })
  ).pipe(Effect.orDie);
  const stage = yield* Alchemy.Stage;
  const stack = yield* Stack;
  if (
    stage !== resources.state.stage ||
    stack.stage !== stage ||
    stack.name !== resources.state.stack
  ) {
    return yield* Effect.die(
      "Preview environment queues require their PR's own stage"
    );
  }
  const member = (account: PreviewQueuePublisher) =>
    `serviceAccount:${resources.service_accounts[account]}`;
  const invoker = `projects/${previewSandboxProject}/serviceAccounts/${resources.service_accounts["tasks-invoker"]}`;

  const topics = yield* Effect.forEach(previewQueueTopicList, topicContract);
  // Every topic's enqueuers may act as the tasks invoker: api and worker.
  const publishers = [...new Set(topics.flatMap((t) => t.enqueuers))];

  const queues = yield* Effect.forEach(topics, (contract) =>
    Queue(contract.logicalId, {
      queueId: resources.queues[contract.topic],
      location: resources.region,
      retryConfig: { ...contract.retryConfig },
    }).pipe(Effect.map((queue) => ({ ...contract, queue })))
  );

  // The invoker's grants stay while draining: queued tasks still need Cloud
  // Tasks to mint the invoker's tokens.
  yield* IAM.Member(previewQueueInvokerGrantLogicalIds.tokenCreator, {
    kind: "iam.serviceAccount",
    name: invoker,
    role: "roles/iam.serviceAccountTokenCreator",
    member: cloudTasksServiceAgent,
  });
  for (const publisher of publishers) {
    yield* IAM.Member(previewQueueInvokerGrantLogicalIds.actAs[publisher], {
      kind: "iam.serviceAccount",
      name: invoker,
      role: "roles/iam.serviceAccountUser",
      member: member(publisher),
    });
  }

  if (mode === "publishing") {
    for (const { logicalId, enqueuers, queue } of queues) {
      for (const enqueuer of enqueuers) {
        yield* IAM.Member(previewQueueEnqueuerLogicalId(logicalId, enqueuer), {
          kind: "cloudtasks.queue",
          name: queue.name,
          role: "roles/cloudtasks.enqueuer",
          member: member(enqueuer),
        });
      }
    }
  }
  return Object.fromEntries(queues.map(({ topic, queue }) => [topic, queue]));
});
