import { describe, expect, test } from "bun:test";
import {
  previewEnvironmentResources,
  previewEnvironmentState,
  previewQueueEnqueuers,
  previewQueueRetryConfigs,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { isOutput, upstream } from "alchemy/Output";
import * as Effect from "effect/Effect";
import { evaluate } from "../stack-evaluation.test-utils";
import {
  declarePreviewEnvironmentQueues,
  type PreviewQueueMode,
} from "./preview-environment-queues";

const repositoryId = 1015951989;
const scope = (prNumber: number) =>
  previewEnvironmentResources({ repositoryId, prNumber });

const declare = (
  prNumber: number,
  mode: PreviewQueueMode,
  stage = scope(prNumber).environment_id,
  stack = { name: previewEnvironmentState.stack, stage }
) =>
  evaluate(
    declarePreviewEnvironmentQueues({ prNumber, mode }).pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    stack
  );

const queueIdsByTopic = {
  "workspace-cache-invalidation": "PreviewEnvironmentQueueCacheInvalidation",
  "workspace-email-automation-unit":
    "PreviewEnvironmentQueueEmailAutomationUnit",
  "workspace-paid-fulfillment": "PreviewEnvironmentQueuePaidFulfillment",
  "workspace-late-payment-recovery":
    "PreviewEnvironmentQueueLatePaymentRecovery",
  "workspace-reservation-hold-cleanup":
    "PreviewEnvironmentQueueReservationHoldCleanup",
} as const;
const queueIds = Object.values(queueIdsByTopic);
const invokerGrantIds = [
  "PreviewEnvironmentTasksInvokerTokenCreator",
  "PreviewEnvironmentTasksInvokerActAsApi",
  "PreviewEnvironmentTasksInvokerActAsWorker",
];
const enqueuerIds = [
  "PreviewEnvironmentQueueCacheInvalidationEnqueuerApi",
  "PreviewEnvironmentQueueCacheInvalidationEnqueuerWorker",
  "PreviewEnvironmentQueueEmailAutomationUnitEnqueuerWorker",
  "PreviewEnvironmentQueuePaidFulfillmentEnqueuerApi",
  "PreviewEnvironmentQueuePaidFulfillmentEnqueuerWorker",
  "PreviewEnvironmentQueueLatePaymentRecoveryEnqueuerApi",
  "PreviewEnvironmentQueueLatePaymentRecoveryEnqueuerWorker",
  "PreviewEnvironmentQueueReservationHoldCleanupEnqueuerApi",
];

const cloudTasksAgent = [
  "serviceAccount:service-759037106024",
  "gcp-sa-cloudtasks.iam.gserviceaccount.com",
].join("@");

describe("per-PR preview environment queues", () => {
  test("declares every resource at the top level under its exact logical ID", async () => {
    const { exit, resources } = await declare(1878, "publishing");
    expect(exit._tag).toBe("Success");
    expect(Object.keys(resources).sort()).toEqual(
      [...queueIds, ...invokerGrantIds, ...enqueuerIds].sort()
    );
    for (const [id, entry] of Object.entries(resources)) {
      expect(entry.LogicalId).toBe(id);
      expect(entry.FQN).toBe(id);
      expect(entry.Namespace).toBeUndefined();
    }
  });

  test("names each queue canonically, in an explicit location, with its topic's retry", async () => {
    const env = scope(1878);
    const { resources } = await declare(1878, "publishing");
    expect<ReadonlyArray<string>>(previewQueueTopics).toEqual(
      Object.keys(queueIdsByTopic)
    );
    for (const topic of previewQueueTopics) {
      const queue = resources[queueIdsByTopic[topic]];
      expect(queue?.Type).toBe("GCP.CloudTasks.Queue");
      expect(queue?.Props).toEqual({
        queueId: env.queues[topic],
        location: "europe-west1",
        retryConfig: previewQueueRetryConfigs[topic],
      });
    }
  });

  test("grants enqueue on each queue to exactly its topic's runtimes, after the queue", async () => {
    const env = scope(1878);
    const { resources } = await declare(1878, "publishing");
    const enqueuers = Object.entries(resources).filter(
      ([, entry]) => entry.Props.role === "roles/cloudtasks.enqueuer"
    );
    expect(enqueuers.map(([id]) => id).sort()).toEqual([...enqueuerIds].sort());
    for (const topic of previewQueueTopics) {
      const queueId = queueIdsByTopic[topic];
      const grants = enqueuers.filter(([, entry]) =>
        Object.keys(upstream(entry.Props.name)).includes(queueId)
      );
      expect(grants.map(([, entry]) => entry.Props.member).sort()).toEqual(
        previewQueueEnqueuers[topic]
          .map((account) => `serviceAccount:${env.service_accounts[account]}`)
          .sort()
      );
      for (const [, entry] of grants) {
        expect(entry.Type).toBe("GCP.IAM.Member");
        expect(entry.Props.kind).toBe("cloudtasks.queue");
        expect(isOutput(entry.Props.name)).toBe(true);
        expect(Object.keys(upstream(entry.Props.name))).toEqual([queueId]);
      }
    }
  });

  test("lets api and worker act as the tasks invoker and Cloud Tasks mint its tokens", async () => {
    const env = scope(1878);
    const { resources } = await declare(1878, "publishing");
    const invoker = {
      kind: "iam.serviceAccount",
      name: `projects/deskohub-workspace-sandbox/serviceAccounts/${env.service_accounts["tasks-invoker"]}`,
    };
    expect(resources.PreviewEnvironmentTasksInvokerTokenCreator?.Props).toEqual(
      {
        ...invoker,
        role: "roles/iam.serviceAccountTokenCreator",
        member: cloudTasksAgent,
      }
    );
    for (const account of ["api", "worker"] as const) {
      const id = `PreviewEnvironmentTasksInvokerActAs${account === "api" ? "Api" : "Worker"}`;
      expect(resources[id]?.Props).toEqual({
        ...invoker,
        role: "roles/iam.serviceAccountUser",
        member: `serviceAccount:${env.service_accounts[account]}`,
      });
    }
  });

  test("draining omits only the enqueue grants", async () => {
    const publishing = await declare(1878, "publishing");
    const draining = await declare(1878, "draining");
    expect(draining.exit._tag).toBe("Success");
    expect(Object.keys(draining.resources).sort()).toEqual(
      [...queueIds, ...invokerGrantIds].sort()
    );
    for (const id of [...queueIds, ...invokerGrantIds]) {
      expect(draining.resources[id]?.Props).toEqual(
        publishing.resources[id]?.Props
      );
    }
  });

  test("keeps two PRs' queues and members disjoint", async () => {
    const [first, second] = await Promise.all([
      declare(1878, "publishing"),
      declare(1879, "publishing"),
    ]);
    // Every PR-specific name: queue IDs, the invoker and each runtime member.
    const names = ({ resources }: typeof first) =>
      Object.values(resources).map((entry) => {
        if (entry.Type === "GCP.CloudTasks.Queue") return entry.Props.queueId;
        return entry.Props.member === cloudTasksAgent
          ? entry.Props.name
          : entry.Props.member;
      });
    const firstNames = new Set(names(first));
    expect(firstNames.size).toBeGreaterThan(0);
    for (const name of names(second)) {
      expect(firstNames.has(name)).toBe(false);
    }
    for (const queueId of queueIds) {
      expect(first.resources[queueId]?.Props.queueId).toStartWith(
        `${scope(1878).environment_id}-`
      );
      expect(second.resources[queueId]?.Props.queueId).toStartWith(
        `${scope(1879).environment_id}-`
      );
    }
  });

  test("refuses a mismatched stack even when the stage service matches", async () => {
    const stage = scope(1878).environment_id;
    for (const stack of [
      { name: "OtherStack", stage },
      {
        name: previewEnvironmentState.stack,
        stage: scope(1879).environment_id,
      },
    ]) {
      const { exit, resources } = await declare(
        1878,
        "publishing",
        stage,
        stack
      );
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  });

  test("declares nothing outside the PR's own stage", async () => {
    for (const stage of [
      scope(1879).environment_id,
      "preview",
      "sandbox",
      `${scope(1878).environment_id}-x`,
      "",
    ]) {
      for (const mode of ["publishing", "draining"] as const) {
        const { exit, resources } = await declare(1878, mode, stage);
        expect(exit._tag).toBe("Failure");
        expect(resources).toEqual({});
      }
    }
  });

  test("refuses a PR number the environment cannot be named for", async () => {
    for (const prNumber of [0, -1, 1.5, 1_000_000_000]) {
      // A fallback to PR 1 would pass both stack and stage checks.
      for (const mode of ["publishing", "draining"] as const) {
        const { exit, resources } = await declare(
          prNumber,
          mode,
          scope(1).environment_id
        );
        expect(exit._tag).toBe("Failure");
        expect(resources).toEqual({});
      }
    }
  });
});
