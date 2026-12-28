import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  isPreviewQueueTopic,
  nightlyWorkerServices,
  previewAutomationQueues,
  previewCacheInvalidationQueue,
  previewHoldCleanupQueues,
  previewPaymentQueues,
  previewProject,
  previewRegion,
  previewServiceOrigin,
  previewServices,
  previewTopicQueues,
  retiredPreviewApiService,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { ConfigProvider, Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { runtimeFor } from "../../preview-runtime.test-utils";
import { ConfiguredCloudTasksPublisher } from "./configured-cloud-tasks-publisher";
import { QueuePublisher } from "./queue-publisher";
import { workspaceQueueTopics } from "./workspace-queue-topics";

const automation = "workspace-email-automation-unit";
const nightly = "workspace-email-automation-unit-nightly";
const audience = "https://worker.example.test";
const workerOrigin =
  "https://g-0123456789abcdef---workspace-tasks-preview-123456789012.europe-west1.run.app";

const invokerEmail = testEmailAddress("invoker");

const publish = async (
  topic: string,
  config: Record<string, string | undefined> = {},
  options: { delaySeconds?: number | undefined } = {}
) => {
  const requests: { endpoint: string; body: unknown }[] = [];
  let tokenRequests = 0;
  const fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const endpoint = String(url);
      if (new URL(endpoint).hostname === "metadata.google.internal") {
        tokenRequests += 1;
        return Response.json({ access_token: "test-token", expires_in: 3600 });
      }
      requests.push({
        endpoint,
        body: JSON.parse(await new Response(init?.body).text()),
      });
      return Response.json({});
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  const result = await Effect.flatMap(QueuePublisher, (publisher) =>
    publisher.publish({
      topic,
      message: { version: 1 },
      options: { ...options, idempotencyKey: "test-publication" },
    })
  ).pipe(
    Effect.provide(ConfiguredCloudTasksPublisher),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(
          Object.defineProperties(
            {
              WORKSPACE_TASKS_PROJECT_ID: "test-project",
              WORKSPACE_TASKS_LOCATION: "europe-west1",
              WORKSPACE_TASKS_AUDIENCE: audience,
              WORKSPACE_TASKS_INVOKER_EMAIL: invokerEmail,
              WORKSPACE_DEPLOYMENT_STAGE: "preview",
            },
            Object.getOwnPropertyDescriptors(config)
          )
        )
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  return { requests, result, tokenRequests };
};

test("a preview automation task uses the nightly queue and the tagged worker URL", async () => {
  const { requests, result } = await publish(automation, {
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
  });
  const queue = `projects/test-project/locations/europe-west1/queues/${nightly}`;
  expect(result._tag).toBe("Success");
  expect(requests).toEqual([
    {
      endpoint: `https://cloudtasks.googleapis.com/v2/${queue}/tasks`,
      body: {
        task: {
          name: expect.stringMatching(new RegExp(`^${queue}/tasks/`)),
          httpRequest: {
            url: `${workerOrigin}/api/queues/workspace/email-automation-unit`,
            httpMethod: "POST",
            headers: { "Content-Type": "application/json" },
            body: Buffer.from('{"version":1}').toString("base64"),
            oidcToken: {
              audience,
              serviceAccountEmail: invokerEmail,
            },
          },
        },
      },
    },
  ]);
});

const manualAudience = previewServiceOrigin("tasks-worker");
const retiredPreviewApiOrigin = previewServiceOrigin("api").replace(
  previewServices.api,
  retiredPreviewApiService
);
const manualWorker = taggedCloudRunOrigin(manualAudience, "g-fedcba9876543210");
const manualPreview = {
  WORKSPACE_TASKS_PROJECT_ID: previewProject,
  WORKSPACE_TASKS_LOCATION: previewRegion,
  WORKSPACE_TASKS_AUDIENCE: manualAudience,
  WORKSPACE_PREVIEW_WORKER_ORIGIN: manualWorker,
  WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: previewAutomationQueues.manual,
};

test("a manual preview automation task uses its dedicated sandbox queue and tagged worker", async () => {
  const { requests, result } = await publish(automation, manualPreview);
  const queue = `projects/${previewProject}/locations/${previewRegion}/queues/${previewAutomationQueues.manual}`;
  expect(result._tag).toBe("Success");
  expect(requests).toEqual([
    {
      endpoint: `https://cloudtasks.googleapis.com/v2/${queue}/tasks`,
      body: {
        task: {
          name: expect.stringMatching(new RegExp(`^${queue}/tasks/`)),
          httpRequest: expect.objectContaining({
            url: `${manualWorker}/api/queues/workspace/email-automation-unit`,
            oidcToken: {
              audience: manualAudience,
              serviceAccountEmail: invokerEmail,
            },
          }),
        },
      },
    },
  ]);
});

test.each([
  { WORKSPACE_TASKS_PROJECT_ID: "another-project" },
  { WORKSPACE_TASKS_LOCATION: "europe-west3" },
  { WORKSPACE_TASKS_AUDIENCE: audience },
  { WORKSPACE_TASKS_AUDIENCE: manualWorker },
  { WORKSPACE_PREVIEW_WORKER_ORIGIN: manualAudience },
  {
    WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
      manualAudience,
      "b-0123456789ab"
    ),
  },
  {
    WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
      previewServiceOrigin("scheduler-worker"),
      "g-fedcba9876543210"
    ),
  },
  { WORKSPACE_PREVIEW_WORKER_ORIGIN: undefined },
  { WORKSPACE_DEPLOYMENT_STAGE: "production" },
])(
  "rejects a manual preview automation destination outside the approved worker %#",
  async (override) => {
    const { requests, result } = await publish(automation, {
      ...manualPreview,
      ...override,
    });
    expect(result._tag).toBe("Failure");
    expect(requests).toEqual([]);
  }
);

test("manual preview workers cannot fall back to the default or nightly queue", async () => {
  const { WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: _queue, ...unnamed } =
    manualPreview;
  for (const config of [
    unnamed,
    {
      WORKSPACE_TASKS_AUDIENCE: previewServiceOrigin("api"),
      WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly,
      WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    },
    { ...manualPreview, WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly },
    {
      ...manualPreview,
      WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly,
      WORKSPACE_TASKS_AUDIENCE: audience,
    },
    { ...manualPreview, WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: automation },
  ]) {
    const { requests, result } = await publish(automation, config);
    expect(result._tag).toBe("Failure");
    expect(requests).toEqual([]);
  }
});

test("nightly workers cannot publish to the manual preview queue", async () => {
  const { requests, result } = await publish(automation, {
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: previewAutomationQueues.manual,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
  });
  expect(result._tag).toBe("Failure");
  expect(requests).toEqual([]);
});

const cacheInvalidation = "workspace-cache-invalidation";
const cacheQueueSetting = {
  [previewCacheInvalidationQueue.variable]:
    previewCacheInvalidationQueue.queueId,
};

test("preview queue settings leave other topics on their own queues", async () => {
  const { requests, result } = await publish(cacheInvalidation, {
    ...manualPreview,
    ...cacheQueueSetting,
  });
  expect(result._tag).toBe("Success");
  expect(requests[0]?.endpoint).toEndWith(`/queues/${cacheInvalidation}/tasks`);
});

test("automation defaults to its logical topic outside Cloud Run previews and the override leaves other queues alone", async () => {
  const otherTopic = "workspace-paid-fulfillment";
  const standard = await publish(automation, {
    WORKSPACE_DEPLOYMENT_STAGE: "production",
  });
  const vercelPreview = await publish(automation, {
    WORKSPACE_DEPLOYMENT_STAGE: undefined,
    VERCEL_ENV: "preview",
  });
  const unboundPreview = await publish(automation);
  expect(unboundPreview.result._tag).toBe("Failure");
  expect(unboundPreview.requests).toEqual([]);
  expect(vercelPreview.requests[0]?.endpoint).toEndWith(
    `/queues/${automation}/tasks`
  );
  const other = await publish(otherTopic, {
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
  });
  expect(standard.requests[0]?.endpoint).toEndWith(
    `/queues/${automation}/tasks`
  );
  expect(other.requests[0]?.endpoint).toEndWith(`/queues/${otherTopic}/tasks`);
});

test.each([
  {
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: "another-queue",
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
  },
  {
    WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    WORKSPACE_DEPLOYMENT_STAGE: "production",
  },
  { WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly },
])("rejects an invalid nightly automation destination %#", async (config) => {
  const { requests, result } = await publish(automation, config);
  expect(result._tag).toBe("Failure");
  expect(requests).toEqual([]);
});

const dedicatedTopics =
  Object.keys(previewTopicQueues).filter(isPreviewQueueTopic);
const queueSettings = (
  queues: Record<string, { variable: string; queueId: string }>
) =>
  Object.fromEntries(
    Object.values(queues).map(({ queueId, variable }) => [variable, queueId])
  );
const paymentQueueSettings = queueSettings(previewPaymentQueues);
const holdCleanupQueueSettings = queueSettings(previewHoldCleanupQueues);
const manualDedicated = {
  ...manualPreview,
  ...paymentQueueSettings,
  ...holdCleanupQueueSettings,
};

test("the manual preview routes paid fulfillment, late payment recovery and hold cleanup through dedicated queues", () => {
  expect(dedicatedTopics).toEqual([
    "workspace-paid-fulfillment",
    "workspace-late-payment-recovery",
    "workspace-reservation-hold-cleanup",
  ]);
  expect(previewTopicQueues["workspace-reservation-hold-cleanup"]).toEqual({
    queueId: "workspace-reservation-hold-cleanup-preview",
    variable: "WORKSPACE_RESERVATION_HOLD_CLEANUP_TASKS_QUEUE_ID",
  });
});

test.each(dedicatedTopics)(
  "manual preview %s uses its dedicated sandbox queue and tagged worker",
  async (topic) => {
    const { requests, result } = await publish(topic, manualDedicated);
    const queue = `projects/${previewProject}/locations/${previewRegion}/queues/${previewTopicQueues[topic].queueId}`;
    expect(result._tag).toBe("Success");
    expect(requests).toEqual([
      {
        endpoint: `https://cloudtasks.googleapis.com/v2/${queue}/tasks`,
        body: {
          task: {
            name: expect.stringMatching(new RegExp(`^${queue}/tasks/`)),
            httpRequest: expect.objectContaining({
              url: `${manualWorker}/api/queues/workspace/${topic.replace("workspace-", "")}`,
              oidcToken: {
                audience: manualAudience,
                serviceAccountEmail: invokerEmail,
              },
            }),
          },
        },
      },
    ]);
  }
);

test.each(dedicatedTopics)(
  "a manual preview without its %s queue refuses instead of using the shared default queue",
  async (topic) => {
    const { variable } = previewTopicQueues[topic];
    const unnamed = { ...manualDedicated, [variable]: undefined };
    for (const config of [
      manualPreview,
      { WORKSPACE_TASKS_AUDIENCE: previewServiceOrigin("api") },
      {
        WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
          manualAudience,
          "b-0123456789ab"
        ),
      },
      {
        WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
          previewServiceOrigin("scheduler-worker"),
          "g-fedcba9876543210"
        ),
      },
      unnamed,
      { ...unnamed, WORKSPACE_PREVIEW_WORKER_ORIGIN: undefined },
      { ...manualDedicated, [variable]: topic },
      ...Object.values(previewTopicQueues)
        .filter((queue) => queue.variable !== variable)
        .map(({ queueId }) => ({ ...manualDedicated, [variable]: queueId })),
    ]) {
      const { requests, result } = await publish(topic, config);
      expect(result._tag).toBe("Failure");
      expect(requests).toEqual([]);
    }
  }
);

test.each(
  dedicatedTopics.flatMap((topic) =>
    [
      { WORKSPACE_TASKS_PROJECT_ID: "another-project" },
      { WORKSPACE_TASKS_LOCATION: "europe-west3" },
      { WORKSPACE_TASKS_AUDIENCE: audience },
      { WORKSPACE_TASKS_AUDIENCE: manualWorker },
      { WORKSPACE_PREVIEW_WORKER_ORIGIN: manualAudience },
      {
        WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
          previewServiceOrigin("scheduler-worker"),
          "g-fedcba9876543210"
        ),
      },
      { WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin },
      { WORKSPACE_DEPLOYMENT_STAGE: "production" },
      { WORKSPACE_DEPLOYMENT_STAGE: undefined, VERCEL_ENV: "preview" },
    ].map((override) => [topic, override] as const)
  )
)(
  "rejects a manual preview %s queue outside the approved worker %#",
  async (topic, override) => {
    const { requests, result } = await publish(topic, {
      ...manualDedicated,
      ...override,
    });
    expect(result._tag).toBe("Failure");
    expect(requests).toEqual([]);
  }
);

test.each(dedicatedTopics)(
  "%s keeps its default queue for production, nightly and Vercel publishers, which cannot name the manual queue",
  async (topic) => {
    const production = { WORKSPACE_DEPLOYMENT_STAGE: "production" };
    const nightlyWorker = {
      WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly,
      WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    };
    const vercel = {
      WORKSPACE_DEPLOYMENT_STAGE: undefined,
      VERCEL_ENV: "preview",
    };
    for (const config of [production, nightlyWorker, vercel]) {
      const { requests, result } = await publish(topic, config);
      expect(result._tag).toBe("Success");
      expect(requests[0]?.endpoint).toEndWith(`/queues/${topic}/tasks`);
      const named = await publish(topic, {
        ...config,
        ...paymentQueueSettings,
        ...holdCleanupQueueSettings,
      });
      expect(named.result._tag).toBe("Failure");
      expect(named.requests).toEqual([]);
    }
  }
);

test("each dedicated queue setting leaves the other topics alone", async () => {
  const manualPayments = { ...manualPreview, ...paymentQueueSettings };
  const manualHoldCleanup = { ...manualPreview, ...holdCleanupQueueSettings };
  for (const config of [manualPayments, manualHoldCleanup, manualDedicated]) {
    const { requests, result } = await publish(cacheInvalidation, {
      ...config,
      ...cacheQueueSetting,
    });
    expect(result._tag).toBe("Success");
    expect(requests[0]?.endpoint).toEndWith(
      `/queues/${cacheInvalidation}/tasks`
    );
  }
  for (const [config, refused] of [
    [manualPayments, Object.keys(previewHoldCleanupQueues)],
    [manualHoldCleanup, Object.keys(previewPaymentQueues)],
  ] as const) {
    for (const topic of refused) {
      const { requests, result } = await publish(topic, config);
      expect(result._tag).toBe("Failure");
      expect(requests).toEqual([]);
    }
  }
  const { requests } = await publish(automation, manualDedicated);
  expect(requests[0]?.endpoint).toEndWith(
    `/queues/${previewAutomationQueues.manual}/tasks`
  );
});

const fioPoll = "workspace-fio-account-poll";
const campaignSend = "workspace-email-campaign-send";
/** Topics the manual preview has no sandbox queue for. */
const manualPreviewRefusedTopics = [
  fioPoll,
  campaignSend,
  "workspace-recovery-wake",
] as const;

test.each<Record<string, string | undefined>>([
  manualPreview,
  manualDedicated,
  ...Object.values(previewServices).map((service) => ({ K_SERVICE: service })),
  // The retired manual API name keeps its refusals.
  { K_SERVICE: retiredPreviewApiService },
  {
    WORKSPACE_TASKS_AUDIENCE: retiredPreviewApiOrigin,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
  },
  // Partial or stray manual settings still identify the manual preview.
  { ...manualPreview, WORKSPACE_PREVIEW_WORKER_ORIGIN: undefined },
  { ...manualPreview, WORKSPACE_TASKS_AUDIENCE: audience },
  { ...manualPreview, WORKSPACE_TASKS_AUDIENCE: manualWorker },
  { ...manualPreview, WORKSPACE_PREVIEW_WORKER_ORIGIN: manualAudience },
  { ...manualPreview, WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin },
  {
    WORKSPACE_TASKS_AUDIENCE: previewServiceOrigin("api"),
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
  },
  {
    WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
      manualAudience,
      "b-0123456789ab"
    ),
  },
  {
    WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
      previewServiceOrigin("scheduler-worker"),
      "g-fedcba9876543210"
    ),
  },
  { ...manualPreview, WORKSPACE_TASKS_PROJECT_ID: "another-project" },
  { ...manualPreview, WORKSPACE_DEPLOYMENT_STAGE: "production" },
  { ...manualPreview, WORKSPACE_DEPLOYMENT_STAGE: undefined },
])(
  "a manual preview refuses Fio polls and campaign sends, immediate or delayed, before any request %#",
  async (config) => {
    for (const topic of manualPreviewRefusedTopics) {
      for (const delaySeconds of [undefined, 35]) {
        const { requests, result } = await publish(topic, config, {
          delaySeconds,
        });
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "QueueMessageSendError", topic },
        });
        expect(requests).toEqual([]);
      }
    }
  }
);

test("a manual preview still publishes its other topics while it refuses Fio polls and campaign sends", async () => {
  const cache = await publish(cacheInvalidation, {
    ...manualDedicated,
    ...cacheQueueSetting,
  });
  expect(cache.result._tag).toBe("Success");
  expect(cache.requests[0]?.endpoint).toEndWith(
    "/queues/workspace-cache-invalidation/tasks"
  );
  for (const topic of dedicatedTopics) {
    const { result } = await publish(topic, manualDedicated);
    expect(result._tag).toBe("Success");
  }
});

test.each([fioPoll, campaignSend])(
  "%s keeps its default queue for production, nightly and Vercel publishers",
  async (topic) => {
    const path = topic.replace(/^workspace-/, "");
    for (const config of [
      { WORKSPACE_DEPLOYMENT_STAGE: "production" },
      {
        K_SERVICE: nightlyWorkerServices["tasks-worker"],
        WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly,
        WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
      },
      { WORKSPACE_DEPLOYMENT_STAGE: undefined, VERCEL_ENV: "preview" },
    ]) {
      for (const delaySeconds of [undefined, 35]) {
        const { requests, result } = await publish(topic, config, {
          delaySeconds,
        });
        expect(result._tag).toBe("Success");
        expect(requests).toEqual([
          {
            endpoint: `https://cloudtasks.googleapis.com/v2/projects/test-project/locations/europe-west1/queues/${topic}/tasks`,
            body: {
              task: expect.objectContaining({
                httpRequest: expect.objectContaining({
                  url: `${config.WORKSPACE_PREVIEW_WORKER_ORIGIN ?? audience}/api/queues/workspace/${path}`,
                }),
              }),
            },
          },
        ]);
        expect(JSON.stringify(requests[0]?.body).includes("scheduleTime")).toBe(
          delaySeconds !== undefined
        );
      }
    }
  }
);

test("a manual preview with the cache queue setting publishes cache invalidations to the sandbox queue and its tagged worker", async () => {
  const { requests, result } = await publish(cacheInvalidation, {
    ...manualPreview,
    ...cacheQueueSetting,
  });
  const queue = `projects/${previewProject}/locations/${previewRegion}/queues/${cacheInvalidation}`;
  expect(result._tag).toBe("Success");
  expect(requests).toEqual([
    {
      endpoint: `https://cloudtasks.googleapis.com/v2/${queue}/tasks`,
      body: {
        task: {
          name: expect.stringMatching(new RegExp(`^${queue}/tasks/`)),
          httpRequest: expect.objectContaining({
            url: `${manualWorker}/api/queues/workspace/cache-invalidation`,
            oidcToken: {
              audience: manualAudience,
              serviceAccountEmail: invokerEmail,
            },
          }),
        },
      },
    },
  ]);
});

test.each<Record<string, string | undefined>>([
  // Worker invokers alone give the manual preview Cloud Tasks settings.
  manualPreview,
  manualDedicated,
  ...Object.values(previewServices).map((service) => ({ K_SERVICE: service })),
  // The retired manual API name keeps its refusals.
  { K_SERVICE: retiredPreviewApiService },
  {
    WORKSPACE_TASKS_AUDIENCE: retiredPreviewApiOrigin,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
  },
  { ...manualPreview, WORKSPACE_PREVIEW_WORKER_ORIGIN: undefined },
  { ...manualPreview, WORKSPACE_TASKS_AUDIENCE: audience },
  {
    WORKSPACE_TASKS_AUDIENCE: previewServiceOrigin("api"),
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
  },
  // The setting never approves a destination outside the manual tasks worker.
  ...[
    { WORKSPACE_TASKS_PROJECT_ID: "another-project" },
    { WORKSPACE_TASKS_LOCATION: "europe-west3" },
    { WORKSPACE_TASKS_AUDIENCE: audience },
    { WORKSPACE_TASKS_AUDIENCE: manualWorker },
    { WORKSPACE_PREVIEW_WORKER_ORIGIN: manualAudience },
    { WORKSPACE_PREVIEW_WORKER_ORIGIN: undefined },
    { WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin },
    {
      WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
        manualAudience,
        "b-0123456789ab"
      ),
    },
    {
      WORKSPACE_PREVIEW_WORKER_ORIGIN: taggedCloudRunOrigin(
        previewServiceOrigin("scheduler-worker"),
        "g-fedcba9876543210"
      ),
    },
    { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    { WORKSPACE_DEPLOYMENT_STAGE: undefined, VERCEL_ENV: "preview" },
    {
      [previewCacheInvalidationQueue.variable]:
        "workspace-cache-invalidation-preview",
    },
    {
      [previewCacheInvalidationQueue.variable]: previewAutomationQueues.manual,
    },
    { [previewCacheInvalidationQueue.variable]: "" },
  ].map((override) => ({
    ...manualPreview,
    ...cacheQueueSetting,
    ...override,
  })),
])(
  "a manual preview refuses cache invalidations without the approved queue setting and destination before any request %#",
  async (config) => {
    const { requests, result } = await publish(cacheInvalidation, config);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "QueueMessageSendError", topic: cacheInvalidation },
    });
    expect(requests).toEqual([]);
  }
);

test("cache invalidations keep the default queue for production, nightly and Vercel publishers, which cannot name the setting", async () => {
  for (const config of [
    { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    {
      K_SERVICE: nightlyWorkerServices["tasks-worker"],
      WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly,
      WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    },
    { WORKSPACE_DEPLOYMENT_STAGE: undefined, VERCEL_ENV: "preview" },
  ]) {
    const { requests, result } = await publish(cacheInvalidation, config);
    expect(result._tag).toBe("Success");
    expect(requests).toEqual([
      {
        endpoint: `https://cloudtasks.googleapis.com/v2/projects/test-project/locations/europe-west1/queues/${cacheInvalidation}/tasks`,
        body: {
          task: expect.objectContaining({
            httpRequest: expect.objectContaining({
              url: `${config.WORKSPACE_PREVIEW_WORKER_ORIGIN ?? audience}/api/queues/workspace/cache-invalidation`,
            }),
          }),
        },
      },
    ]);
    const named = await publish(cacheInvalidation, {
      ...config,
      ...cacheQueueSetting,
    });
    expect(named.result._tag).toBe("Failure");
    expect(named.requests).toEqual([]);
  }
});

const allTopics = Object.keys(workspaceQueueTopics);
const prRuntimes = (["api", "tasks-worker", "scheduler-worker"] as const).map(
  (role) => runtimeFor(12, role)
);
const prResources = runtimeFor(12).resources;
const prWorker = runtimeFor(12).workerOrigin;
const nightlyWorker = {
  K_SERVICE: nightlyWorkerServices["tasks-worker"],
  WORKSPACE_AUTOMATION_TASKS_QUEUE_ID: nightly,
  WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
};
const everyQueueSetting = {
  ...manualDedicated,
  ...cacheQueueSetting,
  K_SERVICE: previewServices["tasks-worker"],
};

const expectRefusedBeforeToken = async (
  topic: string,
  config: Record<string, string | undefined>
) => {
  for (const delaySeconds of [undefined, 35]) {
    const { requests, result, tokenRequests } = await publish(topic, config, {
      delaySeconds,
    });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "QueueMessageSendError", topic },
    });
    expect(requests).toEqual([]);
    expect(tokenRequests).toBe(0);
  }
};

test.each(
  prRuntimes.flatMap(({ input }) =>
    [
      // Its own declared environment, with ordinary task settings added.
      input.env,
      // Stray default, manual, nightly or production settings never apply.
      { ...input.env, WORKSPACE_DEPLOYMENT_STAGE: "production" },
      { ...input.env, WORKSPACE_DEPLOYMENT_STAGE: undefined },
      {
        ...input.env,
        WORKSPACE_DEPLOYMENT_STAGE: undefined,
        VERCEL_ENV: "preview",
      },
      { ...everyQueueSetting, K_SERVICE: input.env.K_SERVICE },
      { ...nightlyWorker, K_SERVICE: input.env.K_SERVICE },
      {
        K_SERVICE: input.env.K_SERVICE,
        WORKSPACE_DEPLOYMENT_STAGE: "production",
      },
      // Its own per-PR destination still belongs to the per-PR publisher.
      {
        K_SERVICE: input.env.K_SERVICE,
        WORKSPACE_TASKS_PROJECT_ID: prResources.project,
        WORKSPACE_TASKS_LOCATION: prResources.region,
        WORKSPACE_TASKS_AUDIENCE: prResources.service_origins["tasks-worker"],
        WORKSPACE_TASKS_INVOKER_EMAIL:
          prResources.service_accounts["tasks-invoker"],
        WORKSPACE_PREVIEW_WORKER_ORIGIN: prWorker,
      },
      // Without any task settings it still refuses rather than fail later.
      {
        K_SERVICE: input.env.K_SERVICE,
        WORKSPACE_TASKS_PROJECT_ID: undefined,
        WORKSPACE_TASKS_AUDIENCE: undefined,
      },
    ].map((config) => [input.env.K_SERVICE, config] as const)
  )
)(
  "per-PR runtime %s refuses every topic here before any token or request %#",
  async (_service, config) => {
    for (const topic of allTopics) {
      await expectRefusedBeforeToken(topic, config);
    }
  }
);

test.each<Record<string, string | undefined>>(
  [
    { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    { WORKSPACE_DEPLOYMENT_STAGE: "production", K_SERVICE: "workspace-api" },
    { WORKSPACE_DEPLOYMENT_STAGE: undefined, VERCEL_ENV: "preview" },
    { WORKSPACE_DEPLOYMENT_STAGE: undefined },
    nightlyWorker,
    everyQueueSetting,
    { ...manualPreview, K_SERVICE: previewServices.api },
  ].flatMap((runtime) =>
    [
      { WORKSPACE_TASKS_AUDIENCE: prResources.service_origins["tasks-worker"] },
      { WORKSPACE_TASKS_AUDIENCE: prResources.service_origins.api },
      { WORKSPACE_PREVIEW_WORKER_ORIGIN: prWorker },
      {
        WORKSPACE_PREVIEW_WORKER_ORIGIN:
          prResources.service_origins["tasks-worker"],
      },
      {
        WORKSPACE_TASKS_INVOKER_EMAIL:
          prResources.service_accounts["tasks-invoker"],
      },
      {
        WORKSPACE_TASKS_INVOKER_EMAIL:
          prResources.service_accounts["frontend-invoker"],
      },
      // No worker origin: the audience doubles as the worker URL.
      {
        WORKSPACE_TASKS_AUDIENCE: prResources.service_origins["tasks-worker"],
        WORKSPACE_PREVIEW_WORKER_ORIGIN: undefined,
      },
    ].map((override) => ({ ...runtime, ...override }))
  )
)(
  "a runtime outside the PR cannot publish any topic to a per-PR destination %#",
  async (config) => {
    for (const topic of allTopics) {
      await expectRefusedBeforeToken(topic, config);
    }
  }
);

test("lookalike names outside the sandbox PR namespace keep the default queues", async () => {
  const prTasks = prResources.services["tasks-worker"];
  for (const config of [
    { K_SERVICE: `${prTasks}`.replace(/^wp-/, "workspace-") },
    { K_SERVICE: prResources.environment_id },
    { WORKSPACE_TASKS_AUDIENCE: `https://${prTasks}.example.test` },
    {
      WORKSPACE_TASKS_AUDIENCE: `https://${prTasks}-123456789012.europe-west1.run.app`,
    },
    { WORKSPACE_TASKS_INVOKER_EMAIL: testEmailAddress(prTasks) },
    {
      WORKSPACE_TASKS_INVOKER_EMAIL: testEmailAddress(prResources.services.api),
    },
    {
      WORKSPACE_TASKS_INVOKER_EMAIL: testEmailAddress(
        `${prResources.services.api}-x`
      ),
    },
  ]) {
    for (const [topic, path] of Object.entries(workspaceQueueTopics)) {
      const production = {
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        WORKSPACE_TASKS_PROJECT_ID: "deskohub-workspace-production",
        ...config,
      };
      const { requests, result, tokenRequests } = await publish(
        topic,
        production
      );
      expect(result._tag).toBe("Success");
      expect(tokenRequests).toBe(1);
      expect(requests).toEqual([
        {
          endpoint: `https://cloudtasks.googleapis.com/v2/projects/${production.WORKSPACE_TASKS_PROJECT_ID}/locations/europe-west1/queues/${topic}/tasks`,
          body: {
            task: expect.objectContaining({
              httpRequest: expect.objectContaining({
                url: `${production.WORKSPACE_TASKS_AUDIENCE ?? audience}${path}`,
              }),
            }),
          },
        },
      ]);
    }
  }
});

test("the absolute DNS name of a PR worker cannot be used by a nightly queue", async () => {
  await expectRefusedBeforeToken(automation, {
    ...nightlyWorker,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: `${prWorker}.`,
  });
});

test("a worker setting that changes while selecting the nightly queue cannot redirect delivery into a PR", async () => {
  let reads = 0;
  const { requests, result, tokenRequests } = await publish(automation, {
    ...nightlyWorker,
    get WORKSPACE_PREVIEW_WORKER_ORIGIN() {
      return ++reads === 1 ? workerOrigin : prWorker;
    },
  });
  expect(result._tag).toBe("Failure");
  expect(tokenRequests).toBe(0);
  expect(requests).toEqual([]);
});

test("only the production project can publish recovery wakes", async () => {
  const topic = "workspace-recovery-wake";
  for (const stage of ["preview", "sandbox", "development", undefined]) {
    const { requests, result } = await publish(topic, {
      WORKSPACE_DEPLOYMENT_STAGE: stage,
      WORKSPACE_TASKS_PROJECT_ID: "deskohub-workspace-production",
    });
    expect(result._tag).toBe("Failure");
    expect(requests).toEqual([]);
  }
  const { requests, result } = await publish(topic, {
    WORKSPACE_DEPLOYMENT_STAGE: "production",
    WORKSPACE_TASKS_PROJECT_ID: "deskohub-workspace-production",
  });
  expect(result._tag).toBe("Success");
  expect(requests[0]?.endpoint).toEndWith(
    "/queues/workspace-recovery-wake/tasks"
  );
});
