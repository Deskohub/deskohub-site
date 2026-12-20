import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type {
  QueueConsumer,
  QueueDelivery,
  QueueDeliveryMode,
  QueueDeliveryOutcome,
} from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import { workspaceQueueTopics } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { Duration, Effect, Redacted } from "effect";
import { type PreviewTaskKeys, previewQueueTask } from "./preview-queue-task";
import {
  databaseUrl,
  envFor,
  foreignSigner,
  identityOf,
  inputFor,
  later,
  own,
  payload,
  sibling,
  signer,
  taskRequest,
  tokenFor,
  validToken,
} from "./preview-queue-task.test-utils";

const ordinaryTopics = [
  "workspace-email-automation-unit",
  "workspace-paid-fulfillment",
  "workspace-late-payment-recovery",
  "workspace-reservation-hold-cleanup",
] as const;
const paid = "workspace-paid-fulfillment";
const handled: QueueDeliveryOutcome = { _tag: "Handled" };
const ownResources = identityOf(own).desired.resources;

const keys: PreviewTaskKeys = async () => signer.publicKey;

/** Builds a task from inputs the types would refuse. */
const taskFor = (
  input: unknown,
  topic: unknown,
  consume: unknown,
  ...taskKeys: [unknown] | []
): ReturnType<typeof previewQueueTask> =>
  Reflect.apply(previewQueueTask, undefined, [
    input,
    topic,
    consume,
    taskKeys.length === 0 ? keys : taskKeys[0],
  ]);

/** A consumer that records each delivery and answers `outcome`. */
const consumer = (
  outcome: () => Effect.Effect<QueueDeliveryOutcome> = () =>
    Effect.succeed(handled)
) => {
  const seen: { delivery: QueueDelivery; mode: QueueDeliveryMode }[] = [];
  const consume: QueueConsumer<never> = (delivery, mode) =>
    Effect.suspend(() => {
      seen.push({ delivery, mode });
      return outcome();
    });
  return { consume, seen };
};

const run = (handler: ReturnType<typeof previewQueueTask>, request: Request) =>
  Effect.runPromise(handler(request));

const logs: unknown[][] = [];
const spies: { mockRestore: () => void }[] = [];
let fetches = 0;
beforeEach(() => {
  logs.length = 0;
  fetches = 0;
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    spies.push(
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args);
      })
    );
  }
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((() => {
      fetches += 1;
      return Promise.reject(new Error("no network in tests"));
    }) as unknown as typeof fetch)
  );
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  // Nothing in this module may reach Google's published keys.
  expect(fetches).toBe(0);
});

const expectNoSecretsLogged = () => {
  const text = JSON.stringify(logs, (_, value) =>
    value instanceof Error ? `${value.message} ${value.stack}` : value
  );
  for (const secret of [
    validToken,
    "synthetic:synthetic",
    payload.marker,
    ownResources.service_accounts["tasks-invoker"],
  ]) {
    expect(text).not.toContain(secret);
  }
};

const expectEmpty = async (response: Response, status: number) => {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.text()).toBe("");
};

test.each(ordinaryTopics)(
  "delivers one authenticated %s task to the consumer in preview mode",
  async (topic) => {
    const { consume, seen } = consumer();
    const response = await run(
      previewQueueTask(inputFor(), topic, consume, keys),
      taskRequest(topic)
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "handled" });
    expect(seen).toEqual([
      {
        delivery: { topic, messageId: "task-7", deliveryCount: 3, payload },
        mode: "preview",
      },
    ]);
    expectNoSecretsLogged();
  }
);

test("ignores the origin the Cloud Run proxy presents", async () => {
  const { consume, seen } = consumer();
  const handler = previewQueueTask(inputFor(), paid, consume, keys);
  const response = await run(
    handler,
    taskRequest(paid, {
      url: `https://proxied.example.test${workspaceQueueTopics[paid]}`,
    })
  );
  expect(response.status).toBe(200);
  expect(seen).toHaveLength(1);
});

const failure = (
  reason: Extract<QueueDeliveryOutcome, { _tag: "Failed" }>["reason"],
  action: Extract<QueueDeliveryOutcome, { _tag: "Failed" }>["action"]
): QueueDeliveryOutcome => ({ _tag: "Failed", reason, action });

test.each([
  ["an invalid payload", { _tag: "Invalid" }, 200, { status: "invalid" }],
  [
    "an acknowledged failure",
    failure("preview_delivery_limit", { _tag: "Acknowledge" }),
    200,
    { status: "acknowledged" },
  ],
  [
    "a default retry",
    failure("unclassified", { _tag: "RetryDefault" }),
    500,
    { error: "Queue delivery failed" },
  ],
  [
    "a delayed retry",
    failure("transient_failure", {
      _tag: "RetryAfter",
      delay: Duration.seconds(60),
    }),
    500,
    { error: "Queue delivery failed" },
  ],
] as const)(
  "answers %s the way a preview delivery does",
  async (_, outcome, status, json) => {
    const { consume, seen } = consumer(() =>
      Effect.succeed(outcome as QueueDeliveryOutcome)
    );
    const response = await run(
      previewQueueTask(inputFor(), paid, consume, keys),
      taskRequest(paid)
    );
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(json);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.mode).toBe("preview");
    expectNoSecretsLogged();
  }
);

test.each(["not json", "", "{"])(
  "acknowledges the undecodable body %j without running the consumer",
  async (body) => {
    const { consume, seen } = consumer();
    const response = await run(
      previewQueueTask(inputFor(), paid, consume, keys),
      taskRequest(paid, { body })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "invalid" });
    expect(seen).toEqual([]);
  }
);

test("answers 500 without logging the payload when the consumer dies", async () => {
  const { consume, seen } = consumer(() =>
    Effect.die(new Error(`secret ${payload.marker} ${validToken}`))
  );
  const response = await run(
    previewQueueTask(inputFor(), paid, consume, keys),
    taskRequest(paid)
  );
  await expectEmpty(response, 500);
  expect(seen).toHaveLength(1);
  expect(logs.length).toBeGreaterThan(0);
  expectNoSecretsLogged();
});

test("runs the consumer once per matching task", async () => {
  const { consume, seen } = consumer();
  const handler = previewQueueTask(inputFor(), paid, consume, keys);
  for (const request of [taskRequest(paid), taskRequest(paid)]) {
    expect((await run(handler, request)).status).toBe(200);
  }
  expect(seen).toHaveLength(2);
});

test.each([
  ["the dedicated cache callback", "workspace-cache-invalidation"],
  ["a topic only production delivers", "workspace-email-campaign-send"],
  ["another production-only topic", "workspace-fio-account-poll"],
  ["an unknown topic", "workspace-unknown"],
])(
  "refuses %s with 503 before authenticating or reading the body",
  async (_, topic) => {
    const { consume, seen } = consumer();
    const request = taskRequest(topic);
    const response = await run(taskFor(inputFor(), topic, consume), request);
    await expectEmpty(response, 503);
    expect(request.bodyUsed).toBe(false);
    expect(seen).toEqual([]);
  }
);

test("refuses a boxed topic name", async () => {
  const { consume, seen } = consumer();
  const request = taskRequest(paid);
  const response = await run(
    taskFor(inputFor(), new String(paid), consume),
    request
  );
  await expectEmpty(response, 503);
  expect(request.bodyUsed).toBe(false);
  expect(seen).toEqual([]);
});

const path = workspaceQueueTopics[paid];
const origin = identityOf(own).workerOrigin;
const unrouted: readonly [string, () => Request][] = [
  ["a GET", () => taskRequest(paid, { method: "GET" })],
  ["a PUT", () => taskRequest(paid, { method: "PUT" })],
  [
    "another topic's path",
    () =>
      taskRequest(paid, {
        url: `${origin}${workspaceQueueTopics["workspace-late-payment-recovery"]}`,
      }),
  ],
  [
    "the cache invalidation path",
    () =>
      taskRequest(paid, {
        url: `${origin}${workspaceQueueTopics["workspace-cache-invalidation"]}`,
      }),
  ],
  ["a trailing slash", () => taskRequest(paid, { url: `${origin}${path}/` })],
  ["a query", () => taskRequest(paid, { url: `${origin}${path}?retry=1` })],
  ["an empty query", () => taskRequest(paid, { url: `${origin}${path}?` })],
  ["a fragment", () => taskRequest(paid, { url: `${origin}${path}#retry` })],
  ["an empty fragment", () => taskRequest(paid, { url: `${origin}${path}#` })],
  [
    "no queue header",
    () =>
      taskRequest(paid, { headers: { "x-cloudtasks-queuename": undefined } }),
  ],
  [
    "another topic's queue",
    () =>
      taskRequest(paid, {
        headers: {
          "x-cloudtasks-queuename":
            ownResources.queues["workspace-late-payment-recovery"],
        },
      }),
  ],
  [
    "the full queue name",
    () =>
      taskRequest(paid, {
        headers: {
          "x-cloudtasks-queuename": `projects/${ownResources.project}/locations/${ownResources.region}/queues/${ownResources.queues[paid]}`,
        },
      }),
  ],
  [
    "a repeated queue header",
    () => {
      const request = taskRequest(paid);
      request.headers.append(
        "x-cloudtasks-queuename",
        ownResources.queues[paid]
      );
      return request;
    },
  ],
  [
    "the same-head sibling PR's task",
    () => taskRequest(paid, { expected: sibling }),
  ],
  [
    "the sibling PR's queue",
    () =>
      taskRequest(paid, {
        headers: {
          "x-cloudtasks-queuename":
            identityOf(sibling).desired.resources.queues[paid],
        },
      }),
  ],
  [
    "the sibling PR's generation",
    () =>
      taskRequest(paid, {
        headers: { [previewGenerationHeader]: identityOf(sibling).generation },
      }),
  ],
  [
    "an old generation",
    () =>
      taskRequest(paid, {
        headers: { [previewGenerationHeader]: identityOf(later).generation },
      }),
  ],
  [
    "no generation",
    () =>
      taskRequest(paid, { headers: { [previewGenerationHeader]: undefined } }),
  ],
];

test.each(unrouted)(
  "refuses %s with 503 before authenticating or reading the body",
  async (_, make) => {
    const { consume, seen } = consumer();
    let keyReads = 0;
    const counted: PreviewTaskKeys = async (...args) => {
      keyReads += 1;
      return keys(...args);
    };
    const request = make();
    const response = await run(
      previewQueueTask(inputFor(), paid, consume, counted),
      request
    );
    await expectEmpty(response, 503);
    expect(request.bodyUsed).toBe(false);
    expect(keyReads).toBe(0);
    expect(seen).toEqual([]);
  }
);

const siblingResources = identityOf(sibling).desired.resources;
const unauthenticated: readonly [
  string,
  () => Promise<string | undefined>,
  number,
][] = [
  ["no token", async () => undefined, 401],
  ["a malformed token", async () => "Bearer not-a-token", 401],
  ["another scheme", async () => `Basic ${validToken}`, 401],
  [
    "a token from untrusted keys",
    async () =>
      `Bearer ${await tokenFor({}, { key: foreignSigner.privateKey })}`,
    401,
  ],
  [
    "the tagged worker audience",
    async () =>
      `Bearer ${await tokenFor({ aud: identityOf(own).workerOrigin })}`,
    401,
  ],
  [
    "the API audience",
    async () =>
      `Bearer ${await tokenFor({ aud: ownResources.service_origins.api })}`,
    401,
  ],
  [
    "the sibling PR's worker audience",
    async () =>
      `Bearer ${await tokenFor({
        aud: siblingResources.service_origins["tasks-worker"],
      })}`,
    401,
  ],
  [
    "an audience list",
    async () =>
      `Bearer ${await tokenFor({
        aud: [ownResources.service_origins["tasks-worker"], "https://x.test"],
      })}`,
    401,
  ],
  [
    "an expired token",
    async () =>
      `Bearer ${await tokenFor({
        iat: Math.floor(Date.now() / 1000) - 7200,
        exp: Math.floor(Date.now() / 1000) - 3600,
      })}`,
    401,
  ],
  [
    "another issuer",
    async () => `Bearer ${await tokenFor({ iss: "https://issuer.test" })}`,
    401,
  ],
  [
    "an unverified email",
    async () => `Bearer ${await tokenFor({ email_verified: false })}`,
    401,
  ],
  [
    "the scheduler invoker",
    async () =>
      `Bearer ${await tokenFor({
        email: ownResources.service_accounts["scheduler-invoker"],
      })}`,
    403,
  ],
  [
    "the same-head sibling PR's tasks invoker",
    async () =>
      `Bearer ${await tokenFor({
        email: siblingResources.service_accounts["tasks-invoker"],
      })}`,
    403,
  ],
];

test.each(unauthenticated)(
  "rejects %s before reading the body or running the consumer",
  async (_, authorization, status) => {
    const { consume, seen } = consumer();
    const request = taskRequest(paid, {
      headers: { authorization: await authorization() },
    });
    const response = await run(
      previewQueueTask(inputFor(), paid, consume, keys),
      request
    );
    await expectEmpty(response, status);
    expect(request.bodyUsed).toBe(false);
    expect(seen).toEqual([]);
    expectNoSecretsLogged();
  }
);

test("rejects with 401 when the injected keys fail", async () => {
  const { consume, seen } = consumer();
  const failing: PreviewTaskKeys = async () => {
    throw new Error(`secret ${validToken}`);
  };
  const request = taskRequest(paid);
  const response = await run(
    previewQueueTask(inputFor(), paid, consume, failing),
    request
  );
  await expectEmpty(response, 401);
  expect(request.bodyUsed).toBe(false);
  expect(seen).toEqual([]);
  expectNoSecretsLogged();
});

const unverified: readonly [string, () => unknown][] = [
  ["the API role", () => inputFor(own, { env: envFor(own, "api") })],
  [
    "the scheduler worker role",
    () => inputFor(own, { env: envFor(own, "scheduler-worker") }),
  ],
  [
    "the same-head sibling PR's worker",
    () => inputFor(own, { env: envFor(sibling) }),
  ],
  ["an old generation's worker", () => inputFor(later, { env: envFor(own) })],
  [
    "the wrong deployment",
    () =>
      inputFor(own, {
        env: {
          ...envFor(own),
          WORKSPACE_PREVIEW_DEPLOYMENT_ID: sibling.deploymentId,
        },
      }),
  ],
  [
    "a worker outside preview",
    () =>
      inputFor(own, {
        env: { ...envFor(own), WORKSPACE_DEPLOYMENT_STAGE: "production" },
      }),
  ],
  [
    "another database",
    () => ({
      ...inputFor(),
      databaseUrl: Redacted.make(
        databaseUrl.replace("queue-task-1.", "queue-task-2.")
      ),
    }),
  ],
  ["an unredacted database URL", () => ({ ...inputFor(), databaseUrl })],
  [
    "a throwing getter",
    () =>
      Object.defineProperty({ ...inputFor() }, "env", {
        get: () => {
          throw new Error(`secret ${databaseUrl}`);
        },
      }),
  ],
  ["no input", () => undefined],
  ["no settings", () => ({ ...inputFor(), env: {} })],
];

test.each(unverified)(
  "refuses every task with 503 when built for %s",
  async (_, input) => {
    const { consume, seen } = consumer();
    const request = taskRequest(paid);
    const response = await run(taskFor(input(), paid, consume), request);
    await expectEmpty(response, 503);
    expect(request.bodyUsed).toBe(false);
    expect(seen).toEqual([]);
    expectNoSecretsLogged();
  }
);

test.each([
  ["no keys", { keys: undefined }],
  ["keys that are not a function", { keys: { getKey: keys } }],
  ["no consumer", { consume: undefined }],
  ["a consumer that is not a function", { consume: {} }],
] as const)(
  "refuses every task with 503 when built with %s",
  async (_, missing) => {
    const { consume, seen } = consumer();
    const request = taskRequest(paid);
    const response = await run(
      taskFor(
        inputFor(),
        paid,
        "consume" in missing ? missing.consume : consume,
        "keys" in missing ? missing.keys : keys
      ),
      request
    );
    await expectEmpty(response, 503);
    expect(request.bodyUsed).toBe(false);
    expect(seen).toEqual([]);
  }
);

test("keeps the runtime it was built with", async () => {
  const { consume, seen } = consumer();
  const input = {
    expected: { ...own },
    env: envFor(own),
    databaseUrl: Redacted.make(databaseUrl),
  };
  const handler = previewQueueTask(input, paid, consume, keys);
  Object.assign(input.expected, sibling);
  Object.assign(input.env, envFor(sibling));

  expect((await run(handler, taskRequest(paid))).status).toBe(200);
  expect(
    (await run(handler, taskRequest(paid, { expected: sibling }))).status
  ).toBe(503);
  expect(seen).toHaveLength(1);
});

test("reads each input setting once, so a drifting getter cannot switch runtimes", async () => {
  const { consume, seen } = consumer();
  const reads = new Map<string, number>();
  const good = envFor(own);
  const drift = envFor(sibling);
  const env = Object.defineProperties(
    {},
    Object.fromEntries(
      Object.keys(good).map((key) => [
        key,
        {
          enumerable: true,
          get: () => {
            const count = (reads.get(key) ?? 0) + 1;
            reads.set(key, count);
            return count === 1 ? good[key] : drift[key];
          },
        },
      ])
    )
  );
  const handler = previewQueueTask(inputFor(own, { env }), paid, consume, keys);
  expect((await run(handler, taskRequest(paid))).status).toBe(200);
  expect(seen).toHaveLength(1);
  expect([...reads.values()].every((count) => count === 1)).toBe(true);
});
