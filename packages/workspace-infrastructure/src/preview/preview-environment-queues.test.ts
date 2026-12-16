import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewEnvironmentState,
  previewQueueEnqueuers,
  previewQueueRetryConfigs,
  previewQueueTopics,
  previewServiceAccounts,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import { isOutput, upstream } from "alchemy/Output";
import * as Effect from "effect/Effect";
import { workspaceQueueContracts } from "../contracts/queue-contracts";
import { evaluate } from "../stack-evaluation.test-utils";
import { outputsFor, resolve, scope } from "./preview-environment.test-utils";
import {
  declarePreviewEnvironmentQueues,
  type PreviewQueueMode,
} from "./preview-environment-queues";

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
const accountIds = Object.values(previewAccountLogicalIds);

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
  test("each preview topic grants enqueue to the runtimes of its Workspace producers", () => {
    // Only the API schedules hold cleanup, so per-PR previews narrow the
    // broader contract, which still lists both workers.
    const narrowed: Partial<Record<string, readonly ("api" | "worker")[]>> = {
      "workspace-reservation-hold-cleanup": ["worker"],
    };
    for (const topic of previewQueueTopics) {
      const contract = workspaceQueueContracts.find(
        (entry) => entry.topic === topic
      );
      if (!contract)
        throw new Error(`Missing Workspace queue contract for ${topic}`);
      // Webhooks have no standalone preview workload. Both workers share one account.
      const runtimes = new Set(
        contract.producers.flatMap((producer) =>
          producer === "webhooks"
            ? []
            : [previewServiceAccounts[producer].runtime]
        )
      );
      for (const runtime of narrowed[topic] ?? []) runtimes.delete(runtime);
      expect([...previewQueueEnqueuers[topic]].sort()).toEqual(
        [...runtimes].sort()
      );
    }
  });

  test("hold cleanup is API-only in previews though its contract lists both workers", async () => {
    const topic = "workspace-reservation-hold-cleanup";
    const contract = workspaceQueueContracts.find(
      (entry) => entry.topic === topic
    );
    expect(contract?.producers).toContain("tasks-worker");
    expect(contract?.producers).toContain("scheduler-worker");
    expect(previewQueueEnqueuers[topic]).toEqual(["api"]);

    const { resources } = await declare(1878, "publishing");
    expect(
      resources.PreviewEnvironmentQueueReservationHoldCleanupEnqueuerWorker
    ).toBeUndefined();
    const workerGrants = Object.entries(resources).filter(
      ([, entry]) =>
        entry.Props.role === "roles/cloudtasks.enqueuer" &&
        Object.keys(upstream(entry.Props.member)).includes(
          previewAccountLogicalIds.worker
        )
    );
    expect(workerGrants.map(([id]) => id).sort()).toEqual([
      "PreviewEnvironmentQueueCacheInvalidationEnqueuerWorker",
      "PreviewEnvironmentQueueEmailAutomationUnitEnqueuerWorker",
      "PreviewEnvironmentQueueLatePaymentRecoveryEnqueuerWorker",
      "PreviewEnvironmentQueuePaidFulfillmentEnqueuerWorker",
    ]);
    // The worker still enqueues other topics, so it keeps acting as the invoker.
    expect(resources.PreviewEnvironmentTasksInvokerActAsWorker).toBeDefined();
  });

  test("declares every resource at the top level under its exact logical ID", async () => {
    const { exit, resources } = await declare(1878, "publishing");
    expect(exit._tag).toBe("Success");
    expect(Object.keys(resources).sort()).toEqual(
      [...accountIds, ...queueIds, ...invokerGrantIds, ...enqueuerIds].sort()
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
      expect(
        grants
          .flatMap(([, entry]) => Object.keys(upstream(entry.Props.member)))
          .sort()
      ).toEqual(
        previewQueueEnqueuers[topic]
          .map((account) => previewAccountLogicalIds[account])
          .sort()
      );
      expect(
        (await resolve(grants.map(([, entry]) => entry.Props.member))).sort()
      ).toEqual(
        previewQueueEnqueuers[topic]
          .map((account) => `serviceAccount:${env.service_accounts[account]}`)
          .sort()
      );
      for (const [, entry] of grants) {
        expect(entry.Type).toBe("GCP.IAM.Member");
        expect(entry.Props.kind).toBe("cloudtasks.queue");
        expect(isOutput(entry.Props.name)).toBe(true);
        expect(await resolve(entry.Props.name)).toBe(
          `projects/${env.project}/locations/${env.region}/queues/${env.queues[topic]}`
        );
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
    for (const id of invokerGrantIds) {
      expect(Object.keys(upstream(resources[id]?.Props.name))).toEqual([
        previewAccountLogicalIds["tasks-invoker"],
      ]);
    }
    expect(
      await resolve(resources.PreviewEnvironmentTasksInvokerTokenCreator?.Props)
    ).toEqual({
      ...invoker,
      role: "roles/iam.serviceAccountTokenCreator",
      member: cloudTasksAgent,
    });
    for (const account of ["api", "worker"] as const) {
      const id = `PreviewEnvironmentTasksInvokerActAs${account === "api" ? "Api" : "Worker"}`;
      expect(Object.keys(upstream(resources[id]?.Props.member))).toEqual([
        previewAccountLogicalIds[account],
      ]);
      expect(await resolve(resources[id]?.Props)).toEqual({
        ...invoker,
        role: "roles/iam.serviceAccountUser",
        member: `serviceAccount:${env.service_accounts[account]}`,
      });
    }
  });

  test("rejects foreign queue, publisher and invoker outputs before granting access", async () => {
    const { resources } = await declare(1878, "publishing");
    const sibling = outputsFor(1879);
    for (const [source, grant] of [
      [
        queueIdsByTopic["workspace-cache-invalidation"],
        "PreviewEnvironmentQueueCacheInvalidationEnqueuerApi",
      ],
      [
        previewAccountLogicalIds.api,
        "PreviewEnvironmentQueueCacheInvalidationEnqueuerApi",
      ],
      [
        previewAccountLogicalIds.worker,
        "PreviewEnvironmentTasksInvokerActAsWorker",
      ],
      [
        previewAccountLogicalIds["tasks-invoker"],
        "PreviewEnvironmentTasksInvokerTokenCreator",
      ],
    ] as const) {
      const props = resources[grant]?.Props;
      await resolve(props);
      await expect(
        resolve(props, { ...outputsFor(1878), [source]: sibling[source] })
      ).rejects.toThrow("Unexpected preview");
    }
  });

  for (const mode of ["publishing", "draining"] as const) {
    test(`never adopts a ${mode} queue, grant or account, even under an ambient adopt policy`, async () => {
      const stage = scope(1878).environment_id;
      const { exit, resources } = await evaluate(
        declarePreviewEnvironmentQueues({ prNumber: 1878, mode }).pipe(
          adopt(true),
          Effect.provideService(Alchemy.Stage, stage)
        ),
        { name: previewEnvironmentState.stack, stage }
      );
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources).sort()).toEqual(
        Object.keys((await declare(1878, mode)).resources).sort()
      );
      expect(new Set(Object.values(resources).map((r) => r.Type))).toEqual(
        new Set([
          "GCP.IAM.ServiceAccount",
          "GCP.CloudTasks.Queue",
          "GCP.IAM.Member",
        ])
      );
      for (const entry of Object.values(resources)) {
        expect(entry.Adopt).toBe(false);
      }
    });
  }

  test("draining omits only the enqueue grants", async () => {
    const publishing = await declare(1878, "publishing");
    const draining = await declare(1878, "draining");
    expect(draining.exit._tag).toBe("Success");
    expect(Object.keys(draining.resources).sort()).toEqual(
      [...accountIds, ...queueIds, ...invokerGrantIds].sort()
    );
    for (const id of [...accountIds, ...queueIds, ...invokerGrantIds]) {
      expect(await resolve(draining.resources[id]?.Props)).toEqual(
        await resolve(publishing.resources[id]?.Props)
      );
    }
  });

  test("keeps two PRs' queues and members disjoint", async () => {
    const [first, second] = await Promise.all([
      declare(1878, "publishing"),
      declare(1879, "publishing"),
    ]);
    // Every PR-specific name: queue IDs, the invoker and each runtime member.
    const names = ({ resources }: typeof first, pr: number) =>
      resolve(
        Object.values(resources).map((entry) => {
          if (entry.Type === "GCP.IAM.ServiceAccount")
            return entry.Props.accountId;
          if (entry.Type === "GCP.CloudTasks.Queue") return entry.Props.queueId;
          return entry.Props.member === cloudTasksAgent
            ? entry.Props.name
            : entry.Props.member;
        }),
        outputsFor(pr)
      );
    const firstNames = new Set(await names(first, 1878));
    expect(firstNames.size).toBeGreaterThan(0);
    for (const name of await names(second, 1879)) {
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
