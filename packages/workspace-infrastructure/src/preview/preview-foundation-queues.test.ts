import { describe, expect, test } from "bun:test";
import { Credentials, GcpEnvironment } from "@alchemy.run/gcp";
import * as CloudTasks from "@alchemy.run/gcp/CloudTasks";
import {
  previewEnvironmentState,
  previewQueueLogicalIds,
  previewQueueRetryConfigs,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { tryFindProviderByType } from "alchemy/Provider";
import * as Stack from "alchemy/Stack";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { evaluate } from "../stack-evaluation.test-utils";
import { scope } from "./preview-environment.test-utils";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import {
  cloudTasksOrigin,
  type PreviewFoundationQueue,
  previewFoundationQueues,
} from "./preview-foundation-queues";

const prNumber = 1878;
const token = "synthetic-access-token";
const project = "deskohub-workspace-sandbox";
const region = "europe-west1";
const env = scope(prNumber);
const parent = `projects/${project}/locations/${region}`;

const queues = previewFoundationQueues(prNumber);

/** Fields a Cloud Tasks answer may differ in. */
interface QueueDrift {
  readonly name?: string;
  readonly state?: string | undefined;
  readonly retryConfig?: object | undefined;
  readonly rateLimits?: object | undefined;
  readonly stackdriverLoggingConfig?: object;
  readonly httpTarget?: object;
  readonly appEngineRoutingOverride?: object;
  readonly purgeTime?: string;
  readonly labels?: Readonly<Record<string, string>>;
}

/** A queue as Cloud Tasks answers for one freshly created by the body. */
const liveQueue = (
  queue: PreviewFoundationQueue,
  overrides: QueueDrift = {}
) => ({
  name: queue.body.name,
  rateLimits: {
    maxDispatchesPerSecond: 500,
    maxBurstSize: 100,
    maxConcurrentDispatches: 1000,
  },
  retryConfig: { ...queue.body.retryConfig },
  state: "RUNNING",
  ...overrides,
});

const notFound = {
  status: 404,
  body: {
    error: {
      code: 404,
      message: "Requested entity was not found.",
      status: "NOT_FOUND",
    },
  },
};

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly body: string | undefined;
}

/** Synthetic Google: answers each `METHOD url` in turn, the last repeating. */
const fakeGoogle = (
  script: Readonly<Record<string, ReadonlyArray<Answer>>>
) => {
  const log: Sent[] = [];
  const queued = new Map(
    Object.entries(script).map(([key, answers]) => [key, [...answers]])
  );
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body =
      init?.body === undefined || init.body === null
        ? undefined
        : new TextDecoder().decode(
            init.body instanceof Uint8Array
              ? init.body
              : new TextEncoder().encode(String(init.body))
          );
    log.push({ method, url, body });
    const answers = queued.get(`${method} ${url}`) ?? [];
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer === undefined) throw new Error(`unscripted ${method} ${url}`);
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    log,
    fetch: Object.assign(fetch, { preconnect: () => undefined }),
  };
};

const environment = Layer.succeed(
  GcpEnvironment,
  Effect.succeed({ accessToken: Redacted.make(token), project, region })
);
const credentials = Layer.succeed(
  Credentials,
  Effect.succeed({ accessToken: Redacted.make(token), projectId: project })
);

/** The real draining foundation's queue rows, by logical ID. */
const drainingQueues = async (pr: number) => {
  const stage = scope(pr).environment_id;
  const { exit, resources } = await evaluate(
    declarePreviewEnvironmentDatabase({ prNumber: pr, mode: "draining" }).pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    { name: previewEnvironmentState.stack, stage }
  );
  expect(exit._tag).toBe("Success");
  return Object.fromEntries(
    Object.entries(resources).filter(
      ([, entry]) => entry.Type === "GCP.CloudTasks.Queue"
    )
  );
};

/** The queue props the draining declaration must hold for a descriptor. */
const declaredProps = (
  queue: PreviewFoundationQueue
): CloudTasks.QueueProps => ({
  queueId: queue.body.name.slice(`${parent}/queues/`.length),
  location: region,
  retryConfig: { ...queue.body.retryConfig },
});

/** Plans a read and applies a create of one queue, as a first deploy does. */
const deploy = (
  logicalId: string,
  props: CloudTasks.QueueProps,
  fetch: typeof globalThis.fetch
) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const found = yield* tryFindProviderByType<CloudTasks.Queue>(
        CloudTasks.Queue.Type
      );
      if (Option.isNone(found)) throw new Error("expected the provider");
      const provider = found.value;
      if (provider.read === undefined) throw new Error("expected a read");
      const read = yield* provider.read({
        id: logicalId,
        fqn: logicalId,
        instanceId: "inst-1",
        olds: props,
        output: undefined,
      });
      const output = yield* provider.reconcile({
        id: logicalId,
        fqn: logicalId,
        instanceId: "inst-1",
        news: props,
        olds: undefined,
        output: undefined,
        session: { note: () => Effect.void },
        bindings: [],
      });
      return { read, output };
    }).pipe(
      Effect.provide(
        CloudTasks.QueueProvider().pipe(
          Layer.provideMerge(
            Layer.mergeAll(environment, credentials, FetchHttpClient.layer)
          )
        )
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(Alchemy.Stage, env.environment_id),
      Effect.provideService(Stack.Stack, {
        name: previewEnvironmentState.stack,
        stage: env.environment_id,
        resources: {},
        bindings: {},
        actions: {},
      })
    )
  );

describe("previewFoundationQueues", () => {
  test("describes every queue of the draining foundation, in order", async () => {
    const declared = await drainingQueues(prNumber);
    expect(queues.map((queue) => queue.logicalId)).toEqual(
      previewQueueTopics.map((topic) => previewQueueLogicalIds[topic])
    );
    expect(queues.map((queue) => queue.logicalId).sort()).toEqual(
      Object.keys(declared).sort()
    );
    for (const [index, topic] of previewQueueTopics.entries()) {
      const queue = queues[index];
      const name = `${parent}/queues/${env.queues[topic]}`;
      expect(queue).toEqual({
        logicalId: previewQueueLogicalIds[topic],
        readUrl: `https://cloudtasks.googleapis.com/v2/${name}`,
        createUrl: `https://cloudtasks.googleapis.com/v2/${parent}/queues`,
        body: { name, retryConfig: previewQueueRetryConfigs[topic] },
        identity: expect.any(Function),
        readAfterCreate: true,
      });
    }
  });

  test("matches the exact requests the installed provider sends for a first create", async () => {
    const declared = await drainingQueues(prNumber);
    for (const queue of queues) {
      const props = declaredProps(queue);
      expect(declared[queue.logicalId]?.Props).toEqual(props);
      const fake = fakeGoogle({
        [`GET ${queue.readUrl}`]: [
          notFound,
          notFound,
          { status: 200, body: liveQueue(queue) },
        ],
        [`POST ${queue.createUrl}`]: [{ status: 200, body: liveQueue(queue) }],
      });

      const exit = await deploy(queue.logicalId, props, fake.fetch);

      if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause));
      expect(exit.value.read).toBeUndefined();
      expect(exit.value.output.name).toBe(queue.body.name);
      // Plan read, reconcile read, create, readback. No PATCH, pause or resume.
      expect(fake.log.map(({ method, url }) => `${method} ${url}`)).toEqual([
        `GET ${queue.readUrl}`,
        `GET ${queue.readUrl}`,
        `POST ${queue.createUrl}`,
        `GET ${queue.readUrl}`,
      ]);
      const posted = fake.log[2]?.body ?? "";
      expect(JSON.parse(posted)).toEqual(queue.body);
      expect(posted).toBe(JSON.stringify(queue.body));
      for (const sent of [fake.log[0], fake.log[1], fake.log[3]]) {
        expect(sent?.body).toBeUndefined();
      }
      expect(queue.identity(JSON.stringify(liveQueue(queue)))).toBe(
        queue.body.name
      );
    }
  });

  test("refuses a readback the provider would patch", async () => {
    const declared = await drainingQueues(prNumber);
    const queue = queues[0];
    if (queue === undefined) throw new Error("expected a queue");
    const drifted = liveQueue(queue, {
      retryConfig: { ...queue.body.retryConfig, maxDoublings: 16 },
    });
    const fake = fakeGoogle({
      [`GET ${queue.readUrl}`]: [
        notFound,
        notFound,
        { status: 200, body: drifted },
      ],
      [`POST ${queue.createUrl}`]: [{ status: 200, body: liveQueue(queue) }],
      [`PATCH ${queue.readUrl}?updateMask=retryConfig`]: [
        { status: 200, body: liveQueue(queue) },
      ],
    });

    const props = declaredProps(queue);
    expect(declared[queue.logicalId]?.Props).toEqual(props);
    await deploy(queue.logicalId, props, fake.fetch);

    expect(fake.log.map(({ method }) => method)).toEqual([
      "GET",
      "GET",
      "POST",
      "GET",
      "PATCH",
    ]);
    expect(queue.identity(JSON.stringify(drifted))).toBeUndefined();
  });

  test("gives a sibling PR distinct requests and refuses its answers", () => {
    const sibling = previewFoundationQueues(prNumber + 1);
    expect(sibling.map((queue) => queue.logicalId)).toEqual(
      queues.map((queue) => queue.logicalId)
    );
    const ours = new Set(
      queues.flatMap((queue) => [queue.readUrl, queue.body.name])
    );
    for (const [index, queue] of sibling.entries()) {
      const own = queues[index];
      if (own === undefined) throw new Error("expected a queue");
      expect(ours.has(queue.readUrl)).toBe(false);
      expect(ours.has(queue.body.name)).toBe(false);
      expect(queue.createUrl).toBe(own.createUrl);
      expect(own.identity(JSON.stringify(liveQueue(queue)))).toBeUndefined();
    }
  });

  test("tolerates Google's duration spelling and omitted provider metadata", () => {
    for (const queue of queues) {
      const { retryConfig } = queue.body;
      const spelled = liveQueue(queue, {
        retryConfig: {
          ...retryConfig,
          minBackoff: retryConfig.minBackoff.replace("s", ".000s"),
          maxRetryDuration: retryConfig.maxRetryDuration.replace("s", ".0s"),
        },
        rateLimits: {
          maxDispatchesPerSecond: 500,
          maxConcurrentDispatches: 1000,
        },
        stackdriverLoggingConfig: { samplingRatio: 0 },
      });
      expect(queue.identity(JSON.stringify(spelled))).toBe(queue.body.name);
    }
  });

  test("refuses drift, overrides and unrecognized config", () => {
    const queue = queues[4];
    if (queue === undefined) throw new Error("expected a queue");
    const { retryConfig } = queue.body;
    const refused: ReadonlyArray<unknown> = [
      liveQueue(queue, { state: "PAUSED" }),
      liveQueue(queue, { state: undefined }),
      liveQueue(queue, { name: `${parent}/queues/wp-other-1878-x` }),
      liveQueue(queue, {
        httpTarget: { uriOverride: { host: "example.test" } },
      }),
      liveQueue(queue, { appEngineRoutingOverride: { service: "default" } }),
      liveQueue(queue, { purgeTime: "2026-12-16T09:00:00Z" }),
      liveQueue(queue, { labels: { owner: "someone" } }),
      liveQueue(queue, { stackdriverLoggingConfig: { samplingRatio: 0.5 } }),
      liveQueue(queue, {
        rateLimits: {
          maxDispatchesPerSecond: 1,
          maxConcurrentDispatches: 1000,
        },
      }),
      liveQueue(queue, {
        rateLimits: {
          maxDispatchesPerSecond: 500,
          maxConcurrentDispatches: 1000,
          maxBurstSize: 100,
          extra: 1,
        },
      }),
      liveQueue(queue, { rateLimits: undefined }),
      liveQueue(queue, { retryConfig: undefined }),
      liveQueue(queue, { retryConfig: { ...retryConfig, maxAttempts: 5 } }),
      liveQueue(queue, {
        retryConfig: { ...retryConfig, maxAttempts: undefined },
      }),
      liveQueue(queue, { retryConfig: { ...retryConfig, minBackoff: "61s" } }),
      liveQueue(queue, { retryConfig: { ...retryConfig, maxBackoff: "900" } }),
      liveQueue(queue, {
        retryConfig: { ...retryConfig, maxRetryDuration: "0s" },
      }),
      liveQueue(queue, { retryConfig: { ...retryConfig, unknown: true } }),
      { error: { code: 404, status: "NOT_FOUND" } },
      [],
      null,
    ];
    for (const answer of refused) {
      expect(queue.identity(JSON.stringify(answer))).toBeUndefined();
    }
    for (const text of ["", "{", "not json"]) {
      expect(queue.identity(text)).toBeUndefined();
    }
  });

  test("refuses a PR number that names no preview environment", () => {
    for (const pr of [0, -1, 1.5, Number.NaN]) {
      expect(() => previewFoundationQueues(pr)).toThrow();
    }
  });

  test("calls only Cloud Tasks", () => {
    for (const queue of queues) {
      expect(queue.readUrl.startsWith(`${cloudTasksOrigin}/v2/`)).toBe(true);
      expect(queue.createUrl.startsWith(`${cloudTasksOrigin}/v2/`)).toBe(true);
    }
  });
});
