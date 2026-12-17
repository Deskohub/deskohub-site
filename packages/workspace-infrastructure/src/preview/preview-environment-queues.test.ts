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
import * as Option from "effect/Option";
import { workspaceQueueContracts } from "../contracts/queue-contracts";
import { evaluate } from "../stack-evaluation.test-utils";
import { outputsFor, resolve, scope } from "./preview-environment.test-utils";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import {
  declarePreviewEnvironmentQueues,
  declarePreviewEnvironmentQueuesAfterDrain,
  type PreviewQueueMode,
  type PreviewQueueTopic,
  remainingQueueTopics,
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

/** Each topic's direct enqueuer grants, by the runtime they grant. */
const enqueuerIdsByTopic = {
  "workspace-cache-invalidation": [
    "PreviewEnvironmentQueueCacheInvalidationEnqueuerApi",
    "PreviewEnvironmentQueueCacheInvalidationEnqueuerWorker",
  ],
  "workspace-email-automation-unit": [
    "PreviewEnvironmentQueueEmailAutomationUnitEnqueuerWorker",
  ],
  "workspace-paid-fulfillment": [
    "PreviewEnvironmentQueuePaidFulfillmentEnqueuerApi",
    "PreviewEnvironmentQueuePaidFulfillmentEnqueuerWorker",
  ],
  "workspace-late-payment-recovery": [
    "PreviewEnvironmentQueueLatePaymentRecoveryEnqueuerApi",
    "PreviewEnvironmentQueueLatePaymentRecoveryEnqueuerWorker",
  ],
  "workspace-reservation-hold-cleanup": [
    "PreviewEnvironmentQueueReservationHoldCleanupEnqueuerApi",
  ],
} as const satisfies Record<PreviewQueueTopic, ReadonlyArray<string>>;

/** Every subset of the topics, each in canonical order. */
const topicSubsets = Array.from(
  { length: 2 ** previewQueueTopics.length },
  (_, mask) => previewQueueTopics.filter((_, bit) => (mask >> bit) & 1)
);

/** Passes a value the mode type rejects, as an untyped caller could. */
const untyped = <T>(value: T): PreviewQueueMode =>
  // A computed key makes `Reflect.get` return an untyped value.
  Reflect.get({ value }, String("value"));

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

  for (const mode of [
    "publishing",
    "draining",
    {
      publishing: [
        "workspace-email-automation-unit",
        "workspace-reservation-hold-cleanup",
      ],
    },
  ] satisfies ReadonlyArray<PreviewQueueMode>) {
    test(`never adopts a ${JSON.stringify(mode)} queue, grant or account, even under an ambient adopt policy`, async () => {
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
  test("keeps the direct enqueue grants of exactly each selected topic set", async () => {
    expect(topicSubsets).toHaveLength(2 ** previewQueueTopics.length);
    expect<ReadonlyArray<string>>(
      Object.values(enqueuerIdsByTopic).flat().sort()
    ).toEqual([...enqueuerIds].sort());
    const publishing = await declare(1878, "publishing");
    const published = await resolve(
      Object.values(publishing.resources).map((entry) => entry.Props)
    );
    const propsOf = new Map(
      Object.keys(publishing.resources).map((id, index) => [
        id,
        published[index],
      ])
    );
    for (const selected of topicSubsets) {
      const { exit, resources } = await declare(1878, {
        publishing: selected,
      });
      expect(exit._tag).toBe("Success");
      const kept = selected.flatMap((topic) => enqueuerIdsByTopic[topic]);
      expect(Object.keys(resources).sort()).toEqual(
        [...accountIds, ...queueIds, ...invokerGrantIds, ...kept].sort()
      );
      // Every declared resource, kept grants included, matches publishing.
      for (const [id, entry] of Object.entries(resources)) {
        expect(entry.Type).toBe(publishing.resources[id]?.Type ?? "missing");
        expect(entry.Adopt).toBe(false);
        expect(await resolve(entry.Props)).toEqual(propsOf.get(id));
      }
    }
  });

  test("an empty selection matches draining and a full one matches publishing", async () => {
    for (const [selection, mode] of [
      [[], "draining"],
      [previewQueueTopics, "publishing"],
    ] as const) {
      const selected = await declare(1878, { publishing: selection });
      const named = await declare(1878, mode);
      expect(Object.keys(selected.resources)).toEqual(
        Object.keys(named.resources)
      );
      for (const [id, entry] of Object.entries(selected.resources)) {
        expect(entry.Type).toBe(named.resources[id]?.Type ?? "missing");
        expect(await resolve(entry.Props)).toEqual(
          await resolve(named.resources[id]?.Props)
        );
      }
    }
  });

  test("keeps hold cleanup's API grant and automation's worker grant alone", async () => {
    const env = scope(1878);
    for (const [topic, id, account] of [
      [
        "workspace-reservation-hold-cleanup",
        "PreviewEnvironmentQueueReservationHoldCleanupEnqueuerApi",
        "api",
      ],
      [
        "workspace-email-automation-unit",
        "PreviewEnvironmentQueueEmailAutomationUnitEnqueuerWorker",
        "worker",
      ],
    ] as const) {
      const { resources } = await declare(1878, { publishing: [topic] });
      const grants = Object.entries(resources).filter(
        ([, entry]) => entry.Props.role === "roles/cloudtasks.enqueuer"
      );
      expect(grants.map(([grant]) => grant)).toEqual([id]);
      const grant = resources[id];
      expect(grant?.Type).toBe("GCP.IAM.Member");
      expect(Object.keys(upstream(grant?.Props.name))).toEqual([
        queueIdsByTopic[topic],
      ]);
      expect(Object.keys(upstream(grant?.Props.member))).toEqual([
        previewAccountLogicalIds[account],
      ]);
      expect(await resolve(grant?.Props)).toEqual({
        kind: "cloudtasks.queue",
        name: `projects/${env.project}/locations/${env.region}/queues/${env.queues[topic]}`,
        role: "roles/cloudtasks.enqueuer",
        member: `serviceAccount:${env.service_accounts[account]}`,
      });
    }
  });

  test("a selection on the database stack drops only the omitted direct enqueuer grants", async () => {
    const stage = scope(1878).environment_id;
    const declareDatabase = (mode: PreviewQueueMode) =>
      evaluate(
        declarePreviewEnvironmentDatabase({ prNumber: 1878, mode }).pipe(
          Effect.provideService(Alchemy.Stage, stage)
        ),
        { name: previewEnvironmentState.stack, stage }
      );
    const selected = [
      "workspace-email-automation-unit",
      "workspace-late-payment-recovery",
    ] as const;
    const publishing = await declareDatabase("publishing");
    const partial = await declareDatabase({ publishing: selected });
    expect(partial.exit._tag).toBe("Success");
    const omitted = previewQueueTopics
      .filter((topic) => !selected.some((kept) => kept === topic))
      .flatMap((topic) => enqueuerIdsByTopic[topic]);
    expect(
      Object.keys(publishing.resources)
        .filter((id) => !(id in partial.resources))
        .sort()
    ).toEqual([...omitted].sort());
    for (const [id, entry] of Object.entries(partial.resources)) {
      expect(entry.Type).toBe(publishing.resources[id]?.Type ?? "missing");
      expect(await resolve(entry.Props)).toEqual(
        await resolve(publishing.resources[id]?.Props)
      );
    }
  });

  test("keeps two PRs' selected grants to their own queues and runtimes", async () => {
    const selection = {
      publishing: ["workspace-cache-invalidation"],
    } satisfies PreviewQueueMode;
    for (const pr of [1878, 1879]) {
      const env = scope(pr);
      const { exit, resources } = await declare(pr, selection);
      expect(exit._tag).toBe("Success");
      for (const id of enqueuerIdsByTopic["workspace-cache-invalidation"]) {
        const props = await resolve(resources[id]?.Props, outputsFor(pr));
        expect(props.name).toBe(
          `projects/${env.project}/locations/${env.region}/queues/${env.queues["workspace-cache-invalidation"]}`
        );
        expect(props.member).toStartWith("serviceAccount:");
        expect(Object.values(env.service_accounts)).toContain(
          props.member.slice("serviceAccount:".length)
        );
      }
      // A sibling PR's queue output is refused before any grant.
      const sibling = pr === 1878 ? 1879 : 1878;
      const queueId = queueIdsByTopic["workspace-cache-invalidation"];
      await expect(
        resolve(
          resources.PreviewEnvironmentQueueCacheInvalidationEnqueuerApi?.Props,
          { ...outputsFor(pr), [queueId]: outputsFor(sibling)[queueId] }
        )
      ).rejects.toThrow("Unexpected preview queue");
    }
    for (const stage of [scope(1879).environment_id, "preview"]) {
      const { exit, resources } = await declare(1878, selection, stage);
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  });

  test("accepts a frozen selection and leaves the caller's value untouched", async () => {
    const topics = Object.freeze([
      "workspace-paid-fulfillment",
      "workspace-reservation-hold-cleanup",
    ] as const);
    const selection = Object.freeze({ publishing: topics });
    const { exit, resources } = await declare(1878, selection);
    expect(exit._tag).toBe("Success");
    expect(
      Object.keys(resources)
        .filter((id) => enqueuerIds.includes(id))
        .sort()
    ).toEqual(
      [
        ...enqueuerIdsByTopic["workspace-paid-fulfillment"],
        ...enqueuerIdsByTopic["workspace-reservation-hold-cleanup"],
      ].sort()
    );
    expect(selection).toEqual({
      publishing: [
        "workspace-paid-fulfillment",
        "workspace-reservation-hold-cleanup",
      ],
    });
  });

  test("refuses any other mode before declaring a resource", async () => {
    const [cache, automation, fulfillment] = previewQueueTopics;
    let reads = 0;
    const invalid: ReadonlyArray<readonly [string, PreviewQueueMode]> = [
      ["unknown string", untyped("publish")],
      ["capitalised", untyped("Publishing")],
      ["string object", untyped(new String("publishing"))],
      ["undefined", untyped(undefined)],
      ["null", untyped(null)],
      ["number", untyped(1)],
      ["bare topic list", untyped([cache])],
      ["no key", untyped({})],
      ["draining key", untyped({ draining: [] })],
      ["extra key", untyped({ publishing: [cache], draining: [] })],
      ["undefined extra key", untyped({ publishing: [cache], x: undefined })],
      ["symbol key", untyped({ publishing: [cache], [Symbol("x")]: true })],
      [
        "hidden extra key",
        untyped(
          Object.defineProperty({ publishing: [cache] }, "x", { value: 1 })
        ),
      ],
      ["inherited key", untyped(Object.create({ publishing: [cache] }))],
      [
        "accessor key",
        untyped({
          get publishing() {
            reads++;
            return [cache];
          },
        }),
      ],
      ["single topic", untyped({ publishing: cache })],
      ["array-like", untyped({ publishing: { 0: cache, length: 1 } })],
      ["set", untyped({ publishing: new Set([cache]) })],
      ["unknown topic", untyped({ publishing: ["workspace-other"] })],
      ["producer name", untyped({ publishing: ["api"] })],
      ["queue suffix", untyped({ publishing: ["cache-invalidation"] })],
      ["queue logical ID", untyped({ publishing: [queueIds[0]] })],
      ["undefined topic", untyped({ publishing: [undefined] })],
      ["nested list", untyped({ publishing: [[cache]] })],
      ["duplicate", untyped({ publishing: [cache, cache] })],
      ["reversed", untyped({ publishing: [automation, cache] })],
      [
        "out of order",
        untyped({ publishing: [cache, fulfillment, automation] }),
      ],
      // biome-ignore lint/suspicious/noSparseArray: a hole must be refused.
      ["hole", untyped({ publishing: [cache, , fulfillment] })],
      [
        "list property",
        untyped({ publishing: Object.assign([cache], { draining: true }) }),
      ],
      [
        "trailing undefined",
        untyped({ publishing: [cache, automation, undefined] }),
      ],
    ];
    for (const [label, mode] of invalid) {
      const { exit, resources } = await declare(1878, mode);
      expect({ label, exit: exit._tag }).toEqual({ label, exit: "Failure" });
      expect({ label, resources }).toEqual({ label, resources: {} });
    }
    expect(reads).toBe(0);
  });
});

const cache: PreviewQueueTopic = "workspace-cache-invalidation";
const automation: PreviewQueueTopic = "workspace-email-automation-unit";
const fulfillment: PreviewQueueTopic = "workspace-paid-fulfillment";
const recovery: PreviewQueueTopic = "workspace-late-payment-recovery";
const cleanup: PreviewQueueTopic = "workspace-reservation-hold-cleanup";

/** Every list the controller may pass after deleting drained queues. */
const suffixes = previewQueueTopics.map((_, index) =>
  previewQueueTopics.slice(index)
);
suffixes.push([]);

/** Passes a list the topic type rejects, as an untyped caller could. */
const untypedTopics = <T>(value: T): ReadonlyArray<PreviewQueueTopic> =>
  Reflect.get({ value }, String("value"));

const declareAfterDrain = (
  prNumber: number,
  remaining: ReadonlyArray<PreviewQueueTopic>
) => {
  const stage = scope(prNumber).environment_id;
  return evaluate(
    declarePreviewEnvironmentQueuesAfterDrain({ prNumber, remaining }).pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    { name: previewEnvironmentState.stack, stage }
  );
};

describe("per-PR preview queues after drain", () => {
  test("accepts exactly the canonical suffixes of the topic list", () => {
    const accepted = topicSubsets.filter((subset) =>
      Option.isSome(remainingQueueTopics(subset))
    );
    expect(accepted.toSorted((a, b) => b.length - a.length)).toEqual(suffixes);
    for (const suffix of suffixes) {
      const copy = Option.getOrThrow(remainingQueueTopics(suffix));
      expect(copy).toEqual(suffix);
      expect(copy).not.toBe(suffix);
      expect(Object.isFrozen(copy)).toBe(true);
      expect(remainingQueueTopics(Object.freeze([...suffix]))).toEqual(
        Option.some(suffix)
      );
    }
  });

  test("keeps the draining stack except each deleted queue", async () => {
    const draining = await declare(1878, "draining");
    const expected = await resolve(
      Object.values(draining.resources).map((entry) => entry.Props)
    );
    const propsOf = new Map(
      Object.keys(draining.resources).map((id, index) => [id, expected[index]])
    );
    for (const remaining of suffixes) {
      const { exit, resources } = await declareAfterDrain(1878, remaining);
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources).sort()).toEqual(
        [
          ...accountIds,
          ...remaining.map((topic) => queueIdsByTopic[topic]),
          ...invokerGrantIds,
        ].sort()
      );
      for (const [id, entry] of Object.entries(resources)) {
        expect(entry.Type).toBe(draining.resources[id]?.Type ?? "missing");
        expect(entry.Adopt).toBe(false);
        expect(await resolve(entry.Props)).toEqual(propsOf.get(id));
      }
    }
  });

  test("never adopts, even under an ambient adopt policy", async () => {
    for (const remaining of suffixes) {
      const stage = scope(1878).environment_id;
      const { exit, resources } = await evaluate(
        declarePreviewEnvironmentQueuesAfterDrain({
          prNumber: 1878,
          remaining,
        }).pipe(adopt(true), Effect.provideService(Alchemy.Stage, stage)),
        { name: previewEnvironmentState.stack, stage }
      );
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources)).not.toHaveLength(0);
      for (const entry of Object.values(resources))
        expect(entry.Adopt).toBe(false);
    }
  });

  test("a mode declaration ignores an untyped remaining list", async () => {
    for (const mode of ["publishing", "draining"] as const) {
      const expected = Object.keys((await declare(1878, mode)).resources);
      expect(expected).toEqual(expect.arrayContaining(queueIds));
      const stage = scope(1878).environment_id;
      const { exit, resources } = await evaluate(
        Reflect.apply(declarePreviewEnvironmentQueues, undefined, [
          { prNumber: 1878, mode, remaining: [] },
          [],
        ]).pipe(Effect.provideService(Alchemy.Stage, stage)),
        { name: previewEnvironmentState.stack, stage }
      );
      expect(exit._tag).toBe("Success");
      expect(Object.keys(resources)).toEqual(expected);
    }
  });

  test("refuses any other remaining list before declaring a resource", async () => {
    let reads = 0;
    const invalid: ReadonlyArray<
      readonly [string, ReadonlyArray<PreviewQueueTopic>]
    > = [
      ["undefined", untypedTopics(undefined)],
      ["null", untypedTopics(null)],
      ["mode", untypedTopics("draining")],
      ["topic", untypedTopics(cleanup)],
      ["object", untypedTopics({ remaining: [cleanup] })],
      ["array-like", untypedTopics({ 0: cleanup, length: 1 })],
      ["set", untypedTopics(new Set([cleanup]))],
      ["prefix", [cache]],
      ["middle", [fulfillment, recovery]],
      ["gap", [automation, fulfillment, cleanup]],
      ["reversed", [cleanup, recovery]],
      ["duplicate", [cleanup, cleanup]],
      ["extended", [...previewQueueTopics, cleanup]],
      ["queue suffix", untypedTopics(["reservation-hold-cleanup"])],
      ["queue logical ID", untypedTopics([queueIds[4]])],
      ["capitalised", untypedTopics([cleanup.toUpperCase()])],
      ["undefined topic", untypedTopics([undefined])],
      ["nested list", untypedTopics([[cleanup]])],
      // biome-ignore lint/suspicious/noSparseArray: a hole must be refused.
      ["hole", untypedTopics([recovery, , cleanup])],
      ["trailing undefined", untypedTopics([cleanup, undefined])],
      ["list property", Object.assign([cleanup], { draining: true })],
      ["symbol key", Object.assign([cleanup], { [Symbol("x")]: true })],
      [
        "hidden key",
        Object.defineProperty([cleanup], "x", { value: 1, enumerable: false }),
      ],
      [
        "accessor element",
        Object.defineProperty([], 0, {
          enumerable: true,
          get() {
            reads++;
            return cleanup;
          },
        }),
      ],
    ];
    for (const [label, remaining] of invalid) {
      expect({
        label,
        valid: Option.isSome(remainingQueueTopics(remaining)),
      }).toEqual({ label, valid: false });
      const { exit, resources } = await declareAfterDrain(1878, remaining);
      expect({ label, exit: exit._tag }).toEqual({ label, exit: "Failure" });
      expect({ label, resources }).toEqual({ label, resources: {} });
    }
    expect(reads).toBe(0);
  });
});
