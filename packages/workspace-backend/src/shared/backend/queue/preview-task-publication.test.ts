import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  type PreviewRole,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { previewProofIdentity } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { ConfigProvider, Effect, Layer, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { WorkerCacheInvalidation } from "../../../workers/cache-invalidation";
import { CacheInvalidation } from "../../cache-invalidation";
import { runtimeFor } from "../../preview-runtime.test-utils";
import { taskId } from "./cloud-tasks-queue-publisher";
import { ConfiguredCloudTasksPublisher } from "./configured-cloud-tasks-publisher";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "./preview-task-publication";
import { QueuePublisher } from "./queue-publisher";
import { workspaceQueueTopics } from "./workspace-queue-topics";

type Runtime = ReturnType<typeof runtimeFor>;
type Settings = Record<string, string | undefined>;

const token = "synthetic-access-token";
const productionSettings = {
  WORKSPACE_TASKS_PROJECT_ID: "deskohub-workspace-production",
  WORKSPACE_TASKS_LOCATION: "europe-west1",
  WORKSPACE_TASKS_AUDIENCE: "https://workspace-tasks-production.example.test",
  WORKSPACE_TASKS_INVOKER_EMAIL: testEmailAddress("tasks-invoker"),
  WORKSPACE_AUTOMATION_TASKS_QUEUE_ID:
    "workspace-email-automation-unit-nightly",
  WORKSPACE_PAID_FULFILLMENT_TASKS_QUEUE_ID: "workspace-paid-fulfillment",
};

// Each role's permitted topics, stated independently of the routing tables.
const permitted = {
  api: [
    "workspace-cache-invalidation",
    "workspace-paid-fulfillment",
    "workspace-late-payment-recovery",
    "workspace-reservation-hold-cleanup",
  ],
  "tasks-worker": [
    "workspace-cache-invalidation",
    "workspace-email-automation-unit",
    "workspace-paid-fulfillment",
    "workspace-late-payment-recovery",
  ],
} satisfies Record<"api" | "tasks-worker", readonly string[]>;
const topics = [
  ...Object.keys(workspaceQueueTopics),
  "unknown",
  "constructor",
  "__proto__",
  "toString",
];

const bindingFor = ({ input }: Runtime) => {
  const bytes = encodePreviewEnvironmentBinding({
    expected: { ...input.expected },
    deployment: {
      id: input.expected.deploymentId,
      origin: `https://deskohub-synthetic-${input.expected.prNumber}.vercel.app`,
    },
  });
  if (!bytes) throw new Error("the synthetic binding must encode");
  return bytes;
};

/** The runtime's own settings, as its container environment declares them. */
const settingsFor = ({ input }: Runtime): Settings => ({
  ...input.env,
  ...productionSettings,
  DATABASE_URL: Redacted.value(input.databaseUrl),
});

const configured = (settings: Settings) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown(
      Object.fromEntries(
        Object.entries(settings).filter(([, value]) => value !== undefined)
      )
    )
  );

/** Records the explicit transport and token, and the ordinary providers. */
const harness = (status = 200) => {
  const requests: { endpoint: string; token: string | null; body: unknown }[] =
    [];
  const ordinary: string[] = [];
  let reads = 0;
  const transport = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        endpoint: String(url),
        token: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(await new Response(init?.body).text()),
      });
      return Response.json({ error: { status: "ALREADY_EXISTS" } }, { status });
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  const ordinaryFetch = Object.assign(
    async (url: RequestInfo | URL) => {
      ordinary.push(String(url));
      return Response.json({ access_token: "ordinary", expires_in: 3600 });
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  const access = {
    get: Effect.sync(() => {
      reads++;
      return token;
    }),
    invalidate: () => Effect.void,
  };
  return {
    requests,
    ordinary,
    reads: () => reads,
    access,
    transport,
    ordinaryFetch,
  };
};
type Harness = ReturnType<typeof harness>;

let globalFetch: ReturnType<typeof spyOn>;
beforeEach(() => {
  globalFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      () => Promise.reject(new Error("the global fetch must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    )
  );
});
afterEach(() => {
  expect(globalFetch).not.toHaveBeenCalled();
  globalFetch.mockRestore();
});

/** Calls with arguments the signatures reject, as an untyped caller can. */
const untypedPublication = (
  ...args: unknown[]
): Layer.Layer<PreviewTaskPublication> =>
  Reflect.apply(previewTaskPublication, undefined, args);
const forgedPublication = (
  ...service: unknown[]
): Layer.Layer<PreviewTaskPublication> =>
  Reflect.apply(Layer.succeed, undefined, [PreviewTaskPublication, ...service]);

const publishOnce = (topic: string) =>
  Effect.flatMap(QueuePublisher, (publisher) =>
    publisher.publish({
      topic,
      message: { version: 1 },
      options: { idempotencyKey: "same" },
    })
  );

/** Publishes through the application's configured publisher. */
const publish = ({
  topic,
  settings,
  publication,
  h,
}: {
  readonly topic: string;
  readonly settings: Settings;
  readonly publication: Layer.Layer<PreviewTaskPublication> | undefined;
  readonly h: Harness;
}) =>
  publishOnce(topic).pipe(
    Effect.provide(
      Layer.mergeAll(
        ConfiguredCloudTasksPublisher,
        publication ?? Layer.empty,
        Layer.succeed(FetchHttpClient.Fetch, h.ordinaryFetch),
        configured(settings)
      )
    ),
    Effect.result,
    Effect.runPromise
  );

const publicationFor = (
  runtime: Runtime,
  h: Harness,
  role: PreviewRole = runtime.input.role
) =>
  untypedPublication({
    binding: bindingFor(runtime),
    role,
    access: h.access,
    transport: h.transport,
  });

const expectRefused = (
  result: Awaited<ReturnType<typeof publish>>,
  topic: string,
  h: Harness
) => {
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "QueueMessageSendError", topic },
  });
  expect(h.reads()).toBe(0);
  expect(h.requests).toEqual([]);
  expect(h.ordinary).toEqual([]);
};

/** The exact task a PR runtime's publication creates for `topic`. */
const expectedTask = (runtime: Runtime, topic: string) => {
  const { resources, workerOrigin, generation } = runtime;
  const queueId = resources.queues[topic];
  if (!queueId) throw new Error(`missing preview queue for ${topic}`);
  const queue = `projects/${resources.project}/locations/${resources.region}/queues/${queueId}`;
  return {
    endpoint: `https://cloudtasks.googleapis.com/v2/${queue}/tasks`,
    token: `Bearer ${token}`,
    body: {
      task: {
        name: `${queue}/tasks/${taskId("same")}`,
        httpRequest: {
          url: `${workerOrigin}/api/queues/workspace/${topic.slice("workspace-".length)}`,
          httpMethod: "POST",
          headers: {
            "Content-Type": "application/json",
            [previewGenerationHeader]: generation,
          },
          body: Buffer.from('{"version":1}').toString("base64"),
          oidcToken: {
            serviceAccountEmail: resources.service_accounts["tasks-invoker"],
            audience: resources.service_origins["tasks-worker"],
          },
        },
      },
    },
  };
};

test("each publishing role reaches only its own PR's permitted queues, untagged audience and generation", async () => {
  for (const role of ["api", "tasks-worker"] as const) {
    for (const topic of topics) {
      const runtime = runtimeFor(1878, role);
      const h = harness();
      const result = await publish({
        topic,
        settings: settingsFor(runtime),
        publication: publicationFor(runtime, h),
        h,
      });
      if (!permitted[role].includes(topic)) {
        expectRefused(result, topic, h);
        continue;
      }
      expect(result).toMatchObject({ _tag: "Success", success: "published" });
      expect(h.requests).toEqual([expectedTask(runtime, topic)]);
      expect(h.reads()).toBe(1);
      expect(h.ordinary).toEqual([]);
      // The audience is the untagged worker service; delivery goes to the tag.
      expect(runtime.resources.service_origins["tasks-worker"]).not.toBe(
        runtime.workerOrigin
      );
    }
  }
});

test("same-commit sibling PRs publish concurrently in separate contexts to their own queues", async () => {
  const runtimes = [
    runtimeFor(1878),
    runtimeFor(18780),
    runtimeFor(1878, "tasks-worker"),
    runtimeFor(18780, "tasks-worker"),
  ];
  expect(new Set(runtimes.map((r) => r.input.expected.commitSha)).size).toBe(1);
  const harnesses = runtimes.map(() => harness());
  const topic = "workspace-paid-fulfillment";
  const results = await Effect.forEach(
    runtimes,
    (runtime, index) => {
      const h = harnesses[index];
      if (!h) throw new Error("missing harness");
      return publishOnce(topic).pipe(
        Effect.provide(
          Layer.merge(
            publicationFor(runtime, h),
            configured(settingsFor(runtime))
          )
        )
      );
    },
    { concurrency: "unbounded" }
  ).pipe(
    // One application publisher serves every context.
    Effect.provide(ConfiguredCloudTasksPublisher),
    Effect.runPromise
  );
  expect(results).toEqual(runtimes.map(() => "published"));
  runtimes.forEach((runtime, index) => {
    expect(harnesses[index]?.requests).toEqual([expectedTask(runtime, topic)]);
  });
});

test("a record for another PR, role or deployment never matches this runtime", async () => {
  const topic = "workspace-paid-fulfillment";
  const cases: {
    readonly record: Runtime;
    readonly role: PreviewRole;
    readonly runtime: Runtime;
  }[] = [
    // Same commit, another PR.
    { record: runtimeFor(18780), role: "api", runtime: runtimeFor(1878) },
    // The record's role differs from the runtime's.
    {
      record: runtimeFor(1878),
      role: "api",
      runtime: runtimeFor(1878, "tasks-worker"),
    },
    {
      record: runtimeFor(1878),
      role: "tasks-worker",
      runtime: runtimeFor(1878),
    },
    // An unsupported role, even in its own runtime.
    {
      record: runtimeFor(1878, "scheduler-worker"),
      role: "scheduler-worker",
      runtime: runtimeFor(1878, "scheduler-worker"),
    },
  ];
  for (const { record, role, runtime } of cases) {
    const h = harness();
    expectRefused(
      await publish({
        topic,
        settings: settingsFor(runtime),
        publication: publicationFor(record, h, role),
        h,
      }),
      topic,
      h
    );
  }
  for (const role of ["API", "", " api", new String("api")]) {
    const runtime = runtimeFor(1878);
    const h = harness();
    expectRefused(
      await publish({
        topic,
        settings: settingsFor(runtime),
        publication: untypedPublication({
          binding: bindingFor(runtime),
          role,
          access: h.access,
          transport: h.transport,
        }),
        h,
      }),
      topic,
      h
    );
  }
});

test("a stale record or a redeployed runtime refuses the other generation", async () => {
  const topic = "workspace-paid-fulfillment";
  const redeployed = () => {
    const runtime = runtimeFor(1878);
    runtime.input.expected.deploymentId = "dpl_Redeployed1878";
    runtime.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID = "dpl_Redeployed1878";
    return runtime;
  };
  for (const [record, runtime] of [
    [runtimeFor(1878), redeployed()],
    [redeployed(), runtimeFor(1878)],
  ] as const) {
    const h = harness();
    expectRefused(
      await publish({
        topic,
        settings: settingsFor(runtime),
        publication: publicationFor(record, h),
        h,
      }),
      topic,
      h
    );
  }
  const current = redeployed();
  const h = harness();
  const result = await publish({
    topic,
    settings: settingsFor(current),
    publication: publicationFor(current, h),
    h,
  });
  expect(result).toMatchObject({ _tag: "Success" });
  const identity = previewProofIdentity(current.input.expected);
  expect(identity?.generation).not.toBe(runtimeFor(1878).generation);
  expect(h.requests).toEqual([
    expectedTask({ ...current, generation: identity?.generation ?? "" }, topic),
  ]);
});

test("any changed, missing or extra-provider runtime setting refuses before token or network access", async () => {
  const topic = "workspace-cache-invalidation";
  const runtime = runtimeFor(1878);
  const declared = [
    "K_SERVICE",
    "K_REVISION",
    "WORKSPACE_SERVICE_ROLE",
    "WORKSPACE_DEPLOYMENT_STAGE",
    "WORKSPACE_PREVIEW_COMMIT_SHA",
    "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
    "WORKSPACE_PREVIEW_BRANCH_TAG",
    "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
    "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
    "WORKSPACE_PREVIEW_WORKER_ORIGIN",
    "DATABASE_URL",
  ];
  const variants: Settings[] = declared.flatMap((name) => [
    { [name]: undefined },
    { [name]: "" },
    // A database URL is compared by its endpoint, so change its host.
    {
      [name]:
        name === "DATABASE_URL"
          ? settingsFor(runtime)[name]?.replace("@ep-", "@ep-x")
          : `${settingsFor(runtime)[name]}x`,
    },
  ]);
  variants.push(
    { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    { WORKSPACE_SERVICE_ROLE: "tasks-worker" },
    {
      DATABASE_URL:
        "postgresql://synthetic:synthetic@db.synthetic.supabase.co/postgres",
    },
    {
      DATABASE_URL: Redacted.value(runtimeFor(18780).input.databaseUrl),
    },
    { WORKSPACE_PREVIEW_WORKER_ORIGIN: runtime.resources.service_origins.api }
  );
  for (const variant of variants) {
    const h = harness();
    expectRefused(
      await publish({
        topic,
        settings: { ...settingsFor(runtime), ...variant },
        publication: publicationFor(runtime, h),
        h,
      }),
      topic,
      h
    );
  }
});

test("a malformed record or dependency refuses and never falls back to the default settings", async () => {
  const topic = "workspace-cache-invalidation";
  const runtime = runtimeFor(1878);
  const valid = bindingFor(runtime);
  const text = new TextDecoder().decode(valid);
  const malformed: unknown[] = [
    new Uint8Array(),
    valid.slice(0, -1),
    new TextEncoder().encode(` ${text}`),
    new TextEncoder().encode(text.replace('"schema"', '"Schema"')),
    Array.from(valid),
    text,
    undefined,
  ];
  const h = harness();
  const layers: Layer.Layer<PreviewTaskPublication>[] = [
    previewTaskPublication(undefined),
    untypedPublication(
      Object.create({
        binding: valid,
        role: "api",
        access: h.access,
        transport: h.transport,
      })
    ),
    untypedPublication({
      binding: valid,
      role: "api",
      access: Object.create(h.access),
      transport: h.transport,
    }),
    ...malformed.map((binding) =>
      untypedPublication({
        binding,
        role: "api",
        access: h.access,
        transport: h.transport,
      })
    ),
    untypedPublication({
      binding: valid,
      role: "api",
      access: {},
      transport: h.transport,
    }),
    untypedPublication({
      binding: valid,
      role: "api",
      access: { get: token, invalidate: () => Effect.void },
      transport: h.transport,
    }),
    untypedPublication({ binding: valid, role: "api", access: h.access }),
    untypedPublication(
      Object.defineProperty(
        { role: "api", access: h.access, transport: h.transport },
        "binding",
        {
          get: () => {
            throw new Error("synthetic getter");
          },
        }
      )
    ),
    // A forged service, even one that offers its own publisher.
    forgedPublication({}),
    forgedPublication({ publish: () => Effect.succeed("published") }),
    forgedPublication(undefined),
  ];
  // Settings that would satisfy the default publisher outside a PR runtime.
  const ordinarySettings: Settings = {
    ...productionSettings,
    WORKSPACE_DEPLOYMENT_STAGE: "production",
  };
  for (const publication of layers) {
    for (const settings of [settingsFor(runtime), ordinarySettings]) {
      expectRefused(
        await publish({ topic, settings, publication, h }),
        topic,
        h
      );
    }
  }
});

test("without the dependency a PR runtime keeps refusing every topic", async () => {
  for (const role of ["api", "tasks-worker"] as const) {
    const runtime = runtimeFor(1878, role);
    for (const topic of topics) {
      const h = harness();
      expectRefused(
        await publish({
          topic,
          settings: settingsFor(runtime),
          publication: undefined,
          h,
        }),
        topic,
        h
      );
    }
  }
  // A PR destination in the ordinary settings is refused as well.
  const runtime = runtimeFor(1878);
  const h = harness();
  expectRefused(
    await publish({
      topic: "workspace-paid-fulfillment",
      settings: {
        ...productionSettings,
        WORKSPACE_TASKS_AUDIENCE:
          runtime.resources.service_origins["tasks-worker"],
      },
      publication: undefined,
      h,
    }),
    "workspace-paid-fulfillment",
    h
  );
});

test("the supplied configuration is read once, and outputs carry no credential", async () => {
  const runtime = runtimeFor(1878);
  const h = harness(500);
  const binding = bindingFor(runtime);
  const access = { ...h.access };
  const input = {
    binding,
    role: "api" as const,
    access,
    transport: h.transport,
  };
  const publication = previewTaskPublication(input);
  binding.fill(0);
  Object.assign(access, { get: Effect.die("replaced token service") });
  Object.assign(input, { role: "tasks-worker", transport: h.ordinaryFetch });
  const topic = "workspace-paid-fulfillment";
  const result = await publish({
    topic,
    settings: settingsFor(runtime),
    publication,
    h,
  });
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "QueueMessageSendError", topic },
  });
  expect(h.requests).toEqual([expectedTask(runtime, topic)]);
  expect(h.ordinary).toEqual([]);
  const output = Bun.inspect(result, { depth: 10 });
  expect(output).not.toContain(token);
  expect(output).not.toContain("synthetic:synthetic");
  expect(output).not.toContain(runtime.input.expected.databaseEndpoint);
});

test("preserves the Cloud Tasks duplicate acknowledgement", async () => {
  const runtime = runtimeFor(1878);
  const h = harness(409);
  const result = await publish({
    topic: "workspace-paid-fulfillment",
    settings: settingsFor(runtime),
    publication: publicationFor(runtime, h),
    h,
  });
  expect(result).toMatchObject({ _tag: "Success", success: "duplicate" });
});

test("worker cache invalidation reaches this PR's cache queue through the dependency", async () => {
  for (const role of ["api", "tasks-worker"] as const) {
    const runtime = runtimeFor(1878, role);
    const h = harness();
    await Effect.flatMap(CacheInvalidation, (cache) =>
      cache.invalidate([workspaceCacheTag(workspaceCacheTags.reservations)])
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          WorkerCacheInvalidation,
          publicationFor(runtime, h),
          Layer.succeed(FetchHttpClient.Fetch, h.ordinaryFetch),
          configured(settingsFor(runtime))
        )
      ),
      Effect.runPromise
    );
    const queueId = runtime.resources.queues["workspace-cache-invalidation"];
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({
      endpoint: `https://cloudtasks.googleapis.com/v2/projects/${runtime.resources.project}/locations/${runtime.resources.region}/queues/${queueId}/tasks`,
      body: {
        task: {
          httpRequest: {
            url: `${runtime.workerOrigin}/api/queues/workspace/cache-invalidation`,
            headers: { [previewGenerationHeader]: runtime.generation },
            oidcToken: {
              audience: runtime.resources.service_origins["tasks-worker"],
            },
          },
        },
      },
    });
    expect(h.ordinary).toEqual([]);
  }
});
