import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { workspaceQueueTopics } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import { reservationInvalidationTags } from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";
import type { PreviewCacheCallbackInput } from "@deskohub/workspace-cloud-run/preview-cache-callback";
import {
  type PreviewRole,
  previewDatabaseEndpoint,
  previewGenerationHeader,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import {
  type Cause,
  Clock,
  Data,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Redacted,
  References,
} from "effect";
import { TestClock } from "effect/testing";
import {
  type PreviewCacheTaskTransport,
  previewCacheTask,
} from "./preview-cache-task";

// Synthetic Neon URL, Vercel hosts and signing keys: no real endpoint or
// credential, and no request leaves the test.
const databaseUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-cache-task-1.eu-central-1.aws.neon.tech/neondb?sslmode=require";
const databaseEndpoint = previewDatabaseEndpoint(databaseUrl);
if (!databaseEndpoint) throw new Error("synthetic URL must parse");

const targetFor = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "feat/1878-preview-cache-task",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_SyntheticCacheTask",
  neonBranchId: "br-synthetic-cache-task",
  databaseEndpoint,
  ...overrides,
});

const sibling = targetFor({
  prNumber: 1879,
  headRef: "feat/1879-sibling",
  deploymentId: "dpl_SyntheticSibling",
  neonBranchId: "br-synthetic-sibling",
});
const later = targetFor({
  commitSha: "b".repeat(40),
  deploymentId: "dpl_SyntheticCacheTaskLater",
});

const identityOf = (expected: PreviewProofTarget) => {
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("synthetic target must resolve");
  return identity;
};

const originOf = (expected: PreviewProofTarget) =>
  `https://workspace-${expected.deploymentId.slice(4).toLowerCase()}.vercel.app`;

/** The role’s declared settings and a synthetic callback origin fingerprint. */
const envFor = (
  expected: PreviewProofTarget,
  role: PreviewRole = "tasks-worker"
): Record<string, string> => {
  const { desired, workerOrigin } = identityOf(expected);
  const service = desired.resources.services[role];
  return {
    K_SERVICE: service,
    K_REVISION: `${service}-${desired.version.revision_tag}`,
    PORT: "8080",
    WORKSPACE_SERVICE_ROLE: role,
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: desired.branch.backend_branch_tag,
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: workerOrigin,
    WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(originOf(expected)),
  };
};

/** The tasks worker's settings without its callback origin fingerprint. */
const unpinnedEnv = (): Record<string, string> => {
  const env = envFor(own);
  delete env.WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256;
  return env;
};

const inputFor = (
  expected = targetFor(),
  overrides: Partial<PreviewCacheCallbackInput> = {}
): PreviewCacheCallbackInput => ({
  expected,
  deployment: { id: expected.deploymentId, origin: originOf(expected) },
  env: envFor(expected),
  databaseUrl: Redacted.make(databaseUrl),
  ...overrides,
});

const own = targetFor();
const ownIdentity = identityOf(own);
const ownResources = ownIdentity.desired.resources;
const callbackUrl = `${originOf(own)}/api/internal/cache-invalidations`;
const queuePath = workspaceQueueTopics["workspace-cache-invalidation"];

const signer = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"]
);
const foreignSigner = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"]
);
const keys: PreviewCacheTaskTransport["keys"] = async () => signer.publicKey;

const base64Url = (value: Uint8Array | object) =>
  Buffer.from(
    value instanceof Uint8Array
      ? value
      : new TextEncoder().encode(JSON.stringify(value))
  ).toString("base64url");

/** A Google-shaped OIDC token from this PR's tasks invoker. */
const tokenFor = async (
  claims: Record<string, unknown> = {},
  key = signer.privateKey
) => {
  const now = Math.floor(Date.now() / 1000);
  const signingInput = `${base64Url({ alg: "RS256", typ: "JWT" })}.${base64Url({
    iss: "https://accounts.google.com",
    aud: ownResources.service_origins["tasks-worker"],
    email: ownResources.service_accounts["tasks-invoker"],
    email_verified: true,
    iat: now,
    exp: now + 3600,
    ...claims,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
};

const validToken = await tokenFor();

/** A transport failure whose message holds a secret, as an HTTP error can. */
class SyntheticTransportError extends Data.TaggedError(
  "SyntheticTransportError"
) {
  override readonly message = `secret ${mintedToken}`;
}
const body = { tags: [...reservationInvalidationTags] };
const mintedToken = "synthetic.minted.token";

/** The Cloud Tasks delivery this PR's cache invalidation queue sends. */
const taskRequest = (
  init: {
    readonly url?: string;
    readonly method?: string;
    readonly headers?: Record<string, string | undefined>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  } = {}
) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries({
    authorization: `Bearer ${validToken}`,
    "content-type": "application/json",
    "x-cloudtasks-queuename":
      ownResources.queues["workspace-cache-invalidation"],
    "x-cloudtasks-taskname": "task-1",
    "x-cloudtasks-taskretrycount": "0",
    [previewGenerationHeader]: ownIdentity.generation,
    ...init.headers,
  })) {
    if (value !== undefined) headers.set(name, value);
  }
  const method = init.method ?? "POST";
  return new Request(init.url ?? `${ownIdentity.workerOrigin}${queuePath}`, {
    method,
    headers,
    body: method === "GET" ? undefined : (init.body ?? JSON.stringify(body)),
    ...(init.signal ? { signal: init.signal } : {}),
  });
};

/** A transport that records every call and answers with `answer`. */
const recorder = (
  answer: (request: Request) => Effect.Effect<Response, unknown> = () =>
    Effect.succeed(new Response(null, { status: 204 })),
  mint: () => Effect.Effect<Redacted.Redacted<string>, unknown> = () =>
    Effect.succeed(Redacted.make(mintedToken))
) => {
  const mints: string[] = [];
  const sent: Request[] = [];
  const mintWaiters: (() => void)[] = [];
  const sendWaiters: (() => void)[] = [];
  const wake = (waiters: (() => void)[]) => {
    for (const resolve of waiters.splice(0)) resolve();
  };
  const waitForCount = (
    items: readonly unknown[],
    waiters: (() => void)[],
    count: number
  ) =>
    Effect.gen(function* () {
      while (items.length < count) {
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              waiters.push(resolve);
            })
        );
      }
      yield* Effect.yieldNow;
    });
  const transport: PreviewCacheTaskTransport = {
    keys,
    mintIdToken: (audience) => {
      mints.push(audience);
      wake(mintWaiters);
      return mint();
    },
    send: (request) => {
      sent.push(request);
      wake(sendWaiters);
      return answer(request);
    },
  };
  return {
    transport,
    mints,
    sent,
    awaitMint: (count = 1) => waitForCount(mints, mintWaiters, count),
    awaitSend: (count = 1) => waitForCount(sent, sendWaiters, count),
  };
};

const run = (handler: ReturnType<typeof previewCacheTask>, request: Request) =>
  Effect.runPromise(handler(request));

const logs: unknown[][] = [];
const consoleSpies: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  logs.length = 0;
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    consoleSpies.push(
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args);
      })
    );
  }
});
afterEach(() => {
  for (const spy of consoleSpies.splice(0)) spy.mockRestore();
});

const expectNoSecretsLogged = () => {
  const text = JSON.stringify(logs, (_, value) =>
    value instanceof Error ? value.message : value
  );
  for (const secret of [
    validToken,
    mintedToken,
    "synthetic:synthetic",
    reservationInvalidationTags[0],
  ]) {
    expect(text).not.toContain(secret);
  }
};

test("forwards one valid task to the approved frontend route", async () => {
  const { transport, mints, sent } = recorder();
  const handler = previewCacheTask(inputFor(), transport);
  const response = await run(
    handler,
    taskRequest({
      headers: {
        cookie: "session=synthetic",
        "x-forwarded-for": "203.0.113.1",
        "x-vercel-protection-bypass": "synthetic-bypass",
      },
    })
  );
  expect(response.status).toBe(204);
  expect(mints).toEqual([originOf(own)]);
  expect(sent).toHaveLength(1);
  const [request] = sent;
  if (!request) throw new Error("expected one callback");
  expect(request.method).toBe("POST");
  expect(request.url).toBe(callbackUrl);
  expect(request.redirect).toBe("error");
  expect(Object.fromEntries(request.headers)).toEqual({
    authorization: `Bearer ${mintedToken}`,
    "content-type": "application/json",
    [previewGenerationHeader]: ownIdentity.generation,
  });
  expect(await request.json()).toEqual(body);
  expectNoSecretsLogged();
});

test("forwards paths and mints a fresh token for each task", async () => {
  const { transport, mints, sent } = recorder();
  const handler = previewCacheTask(inputFor(), transport);
  const paths = { paths: ["/en-US/faq"] };
  for (const payload of [paths, body]) {
    const response = await run(
      handler,
      taskRequest({ body: JSON.stringify(payload) })
    );
    expect(response.status).toBe(204);
  }
  expect(mints).toHaveLength(2);
  expect(await Promise.all(sent.map((request) => request.json()))).toEqual([
    paths,
    body,
  ]);
});

const unroutedRequests: readonly [string, () => Request][] = [
  ["a GET", () => taskRequest({ method: "GET" })],
  ["a PUT", () => taskRequest({ method: "PUT" })],
  [
    "another topic's path",
    () =>
      taskRequest({
        url: `${ownIdentity.workerOrigin}${workspaceQueueTopics["workspace-paid-fulfillment"]}`,
      }),
  ],
  [
    "the frontend callback path",
    () =>
      taskRequest({
        url: `${ownIdentity.workerOrigin}/api/internal/cache-invalidations`,
      }),
  ],
  [
    "a query string",
    () => taskRequest({ url: `${ownIdentity.workerOrigin}${queuePath}?x=1` }),
  ],
  [
    "a fragment",
    () => taskRequest({ url: `${ownIdentity.workerOrigin}${queuePath}#x` }),
  ],
  [
    "no queue header",
    () => taskRequest({ headers: { "x-cloudtasks-queuename": undefined } }),
  ],
  [
    "another topic's queue",
    () =>
      taskRequest({
        headers: {
          "x-cloudtasks-queuename":
            ownResources.queues["workspace-paid-fulfillment"],
        },
      }),
  ],
  [
    "the sibling PR's queue",
    () =>
      taskRequest({
        headers: {
          "x-cloudtasks-queuename":
            identityOf(sibling).desired.resources.queues[
              "workspace-cache-invalidation"
            ],
        },
      }),
  ],
  [
    "a stale generation",
    () =>
      taskRequest({
        headers: { [previewGenerationHeader]: identityOf(later).generation },
      }),
  ],
  [
    "no generation",
    () => taskRequest({ headers: { [previewGenerationHeader]: undefined } }),
  ],
];

test.each(unroutedRequests)(
  "refuses %s with 503 before authenticating or reading the body",
  async (_, make) => {
    const { transport, mints, sent } = recorder();
    const request = make();
    const response = await run(
      previewCacheTask(inputFor(), transport),
      request
    );
    expect(response.status).toBe(503);
    expect(request.bodyUsed).toBe(false);
    expect(mints).toEqual([]);
    expect(sent).toEqual([]);
  }
);

const unauthenticated: readonly [
  string,
  () => Promise<string | undefined>,
  number,
][] = [
  ["no token", async () => undefined, 401],
  ["a malformed token", async () => "Bearer not-a-token", 401],
  [
    "a token from untrusted keys",
    async () => `Bearer ${await tokenFor({}, foreignSigner.privateKey)}`,
    401,
  ],
  [
    "another audience",
    async () =>
      `Bearer ${await tokenFor({ aud: ownResources.service_origins.api })}`,
    401,
  ],
  [
    "the frontend audience",
    async () => `Bearer ${await tokenFor({ aud: originOf(own) })}`,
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
    "the frontend invoker",
    async () =>
      `Bearer ${await tokenFor({
        email: ownResources.service_accounts["frontend-invoker"],
      })}`,
    403,
  ],
  [
    "the sibling PR's tasks invoker",
    async () =>
      `Bearer ${await tokenFor({
        email:
          identityOf(sibling).desired.resources.service_accounts[
            "tasks-invoker"
          ],
      })}`,
    403,
  ],
];

test.each(unauthenticated)(
  "rejects %s without minting or calling the frontend",
  async (_, authorization, status) => {
    const { transport, mints, sent } = recorder();
    const response = await run(
      previewCacheTask(inputFor(), transport),
      taskRequest({ headers: { authorization: await authorization() } })
    );
    expect(response.status).toBe(status);
    expect(mints).toEqual([]);
    expect(sent).toEqual([]);
    expectNoSecretsLogged();
  }
);

test.each([
  ["an extra field", JSON.stringify({ ...body, origin: "https://x.test" })],
  ["an unknown tag", JSON.stringify({ tags: ["not-a-workspace-tag"] })],
  ["no tags or paths", "{}"],
  ["an empty tag batch", JSON.stringify({ tags: [] })],
  ["a non-JSON body", "tags=reservations"],
  ["an empty body", ""],
  ["a JSON array", "[]"],
])("drops %s with 204 and no callback", async (_, payload) => {
  const { transport, mints, sent } = recorder();
  const response = await run(
    previewCacheTask(inputFor(), transport),
    taskRequest({ body: payload })
  );
  expect(response.status).toBe(204);
  expect(mints).toEqual([]);
  expect(sent).toEqual([]);
});

const redirected = (status: number) => {
  const response = new Response(null, { status });
  Object.defineProperty(response, "redirected", { value: true });
  return response;
};

test.each([
  ["a 200", () => Effect.succeed(new Response("ok", { status: 200 }))],
  ["a 202", () => Effect.succeed(new Response(null, { status: 202 }))],
  ["a 302", () => Effect.succeed(new Response(null, { status: 302 }))],
  [
    "a 204 from another URL",
    () => {
      const wrong = new Response(null, { status: 204 });
      Object.defineProperty(wrong, "url", {
        value: "https://other.vercel.app",
      });
      return Effect.succeed(wrong);
    },
  ],
  [
    "a response with a forged status",
    () => {
      const wrong = new Response(null, { status: 502 });
      Object.defineProperty(wrong, "status", { value: 204 });
      return Effect.succeed(wrong);
    },
  ],
  ["a redirected 204", () => Effect.succeed(redirected(204))],
  ["an opaque redirect", () => Effect.succeed(Response.redirect(callbackUrl))],
  [
    "a 500 with a body",
    () =>
      Effect.succeed(new Response(`secret ${mintedToken}`, { status: 500 })),
  ],
  ["a 401", () => Effect.succeed(new Response(null, { status: 401 }))],
  ["a send failure", () => Effect.fail(new SyntheticTransportError())],
  ["a send defect", () => Effect.die(new Error(`secret ${mintedToken}`))],
  [
    "a thrown send",
    (): Effect.Effect<Response> => {
      throw new Error(`secret ${mintedToken}`);
    },
  ],
  [
    "a non-Response answer",
    () => Effect.succeed({ status: 204 } as unknown as Response),
  ],
] as const)(
  "answers 500 on %s after one callback, without retrying",
  async (_, answer) => {
    const { transport, mints, sent } = recorder(answer);
    const response = await run(
      previewCacheTask(inputFor(), transport),
      taskRequest()
    );
    expect(response.status).toBe(500);
    expect(mints).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(logs.length).toBeGreaterThan(0);
    expectNoSecretsLogged();
  }
);

test.each([
  ["an empty token", () => Effect.succeed(Redacted.make(""))],
  ["a blank token", () => Effect.succeed(Redacted.make("  "))],
  [
    "a token with embedded whitespace",
    () => Effect.succeed(Redacted.make("invalid token")),
  ],
  ["a mint failure", () => Effect.fail(new SyntheticTransportError())],
  [
    "an unredacted token",
    () => Effect.succeed(mintedToken as unknown as Redacted.Redacted<string>),
  ],
  [
    "a thrown mint",
    (): Effect.Effect<Redacted.Redacted<string>> => {
      throw new Error(`secret ${mintedToken}`);
    },
  ],
] as const)(
  "answers 500 on %s without calling the frontend",
  async (_, mint) => {
    const { transport, mints, sent } = recorder(undefined, mint);
    const response = await run(
      previewCacheTask(inputFor(), transport),
      taskRequest()
    );
    expect(response.status).toBe(500);
    expect(mints).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(logs.length).toBeGreaterThan(0);
    expectNoSecretsLogged();
  }
);

const unverified: readonly [string, () => PreviewCacheCallbackInput][] = [
  ["the api role", () => inputFor(own, { env: envFor(own, "api") })],
  [
    "the scheduler worker role",
    () => inputFor(own, { env: envFor(own, "scheduler-worker") }),
  ],
  ["the sibling PR's worker", () => inputFor(own, { env: envFor(sibling) })],
  ["a stale worker generation", () => inputFor(later, { env: envFor(own) })],
  [
    "a sibling origin substituted for the approved deployment's origin",
    () =>
      inputFor(own, {
        deployment: { id: own.deploymentId, origin: originOf(sibling) },
      }),
  ],
  [
    "a worker without a callback origin fingerprint",
    () => inputFor(own, { env: unpinnedEnv() }),
  ],
  [
    "a worker that only inherits its callback origin fingerprint",
    () =>
      inputFor(own, {
        env: Object.setPrototypeOf(unpinnedEnv(), {
          WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(originOf(own)),
        }),
      }),
  ],
  [
    "an uppercase callback origin fingerprint",
    () =>
      inputFor(own, {
        env: {
          ...envFor(own),
          WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(
            originOf(own)
          ).toUpperCase(),
        },
      }),
  ],
  [
    "a malformed callback origin fingerprint",
    () =>
      inputFor(own, {
        env: {
          ...envFor(own),
          WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: "not-a-digest",
        },
      }),
  ],
  [
    "the sibling PR's callback origin fingerprint",
    () =>
      inputFor(own, {
        env: {
          ...envFor(own),
          WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(
            originOf(sibling)
          ),
        },
      }),
  ],
  [
    "a stale deployment's callback origin fingerprint",
    () =>
      inputFor(later, {
        env: {
          ...envFor(later),
          WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(originOf(own)),
        },
      }),
  ],
  [
    "a raw frontend origin beside a matching fingerprint",
    () =>
      inputFor(own, {
        env: {
          ...envFor(own),
          WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN: originOf(own),
        },
      }),
  ],
  [
    "a raw frontend origin overriding the approved destination",
    () =>
      inputFor(own, {
        env: {
          ...envFor(own),
          WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN: originOf(sibling),
        },
      }),
  ],
  [
    "a raw frontend origin without a fingerprint",
    () =>
      inputFor(own, {
        env: {
          ...unpinnedEnv(),
          WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN: originOf(own),
        },
      }),
  ],
  [
    "the sibling PR's deployment",
    () =>
      inputFor(own, {
        deployment: { id: sibling.deploymentId, origin: originOf(sibling) },
      }),
  ],
  [
    "a stale deployment",
    () =>
      inputFor(later, {
        deployment: { id: own.deploymentId, origin: originOf(own) },
      }),
  ],
  [
    "a non-preview deployment origin",
    () =>
      inputFor(own, {
        deployment: {
          id: own.deploymentId,
          origin: "https://workspace.example.com",
        },
      }),
  ],
  [
    "another database",
    () =>
      inputFor(own, {
        databaseUrl: Redacted.make(
          databaseUrl.replace("cache-task-1.", "cache-task-2.")
        ),
      }),
  ],
  [
    "an unredacted database URL",
    () =>
      ({
        ...inputFor(),
        databaseUrl,
      }) as unknown as PreviewCacheCallbackInput,
  ],
  [
    "a throwing getter",
    () =>
      Object.defineProperty({ ...inputFor() }, "env", {
        get: () => {
          throw new Error(`secret ${databaseUrl}`);
        },
      }),
  ],
  ["no input", () => undefined as unknown as PreviewCacheCallbackInput],
];

test.each(unverified)(
  "refuses every task with 503 when built for %s",
  async (_, input) => {
    const { transport, mints, sent } = recorder();
    const response = await run(
      previewCacheTask(input(), transport),
      taskRequest()
    );
    expect(response.status).toBe(503);
    expect(mints).toEqual([]);
    expect(sent).toEqual([]);
    expectNoSecretsLogged();
  }
);

test.each(["keys", "mintIdToken", "send"] as const)(
  "refuses every task with 503 without a transport %s",
  async (member) => {
    const { transport, mints, sent } = recorder();
    const response = await run(
      previewCacheTask(inputFor(), { ...transport, [member]: undefined }),
      taskRequest()
    );
    expect(response.status).toBe(503);
    expect(mints).toEqual([]);
    expect(sent).toEqual([]);
  }
);

test("keeps the runtime and transport it was built with", async () => {
  const { transport, mints, sent } = recorder();
  const other = recorder();
  const input = {
    expected: { ...own },
    deployment: { id: own.deploymentId, origin: originOf(own) },
    env: envFor(own),
    databaseUrl: Redacted.make(databaseUrl),
  };
  const mutableTransport = { ...transport };
  const handler = previewCacheTask(input, mutableTransport);
  Object.assign(input.expected, sibling);
  Object.assign(input.env, envFor(sibling));
  input.deployment.origin = originOf(sibling);
  input.deployment.id = sibling.deploymentId;
  Object.assign(mutableTransport, other.transport);

  expect((await run(handler, taskRequest())).status).toBe(204);
  expect(mints).toEqual([originOf(own)]);
  expect(sent.map((request) => request.url)).toEqual([callbackUrl]);
  expect(other.mints).toEqual([]);
  expect(other.sent).toEqual([]);
});

test("reads each input setting once, so a drifting getter cannot switch runtimes", async () => {
  const { transport, sent } = recorder();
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
  const handler = previewCacheTask(inputFor(own, { env }), transport);
  expect((await run(handler, taskRequest())).status).toBe(204);
  expect(sent.map((request) => request.url)).toEqual([callbackUrl]);
  expect([...reads.values()].every((count) => count === 1)).toBe(true);
});

interface CapturedLog {
  readonly level: string;
  readonly message: unknown;
  readonly annotations: Record<string, unknown>;
  readonly cause: Cause.Cause<unknown>;
}

const runWithClock = <A, E>(
  program: (
    captured: readonly CapturedLog[]
  ) => Effect.Effect<A, E, TestClock.TestClock>
) => {
  const captured: CapturedLog[] = [];
  const logger = Logger.make(({ logLevel, message, cause, fiber }) => {
    captured.push({
      level: logLevel,
      message,
      annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
      cause,
    });
  });
  return Effect.runPromise(
    program(captured).pipe(
      Effect.provide(Layer.merge(TestClock.layer(), Logger.layer([logger])))
    )
  ).then((result) => ({ result, captured }));
};

const expectNoSensitiveTelemetry = (
  captured: readonly CapturedLog[],
  extraSecrets: readonly string[] = []
) => {
  const serialized = JSON.stringify(captured, (_, value) =>
    value instanceof Error ? value.message : value
  );
  for (const secret of [
    validToken,
    mintedToken,
    callbackUrl,
    originOf(own),
    databaseUrl,
    "synthetic:synthetic",
    reservationInvalidationTags[0],
    "/en-US/faq",
    ...extraSecrets,
  ]) {
    expect(serialized).not.toContain(secret);
  }
  expectNoSecretsLogged();
};

const signalWaitingSend =
  (onStop: () => void, secretMessage?: string) => (request: Request) =>
    Effect.tryPromise(
      () =>
        new Promise<Response>((_, reject) => {
          const stop = () => {
            onStop();
            reject(
              new Error(
                secretMessage ?? `aborted ${request.url} Bearer ${mintedToken}`
              )
            );
          };
          if (request.signal.aborted) {
            stop();
            return;
          }
          request.signal.addEventListener("abort", stop, { once: true });
        })
    );

test("times out a stalled mint at 20 seconds with no-store 500, sanitized warning, and no callback", async () => {
  let mintInterrupted = false;
  const { transport, mints, sent, awaitMint } = recorder(undefined, () =>
    Effect.never.pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          mintInterrupted = true;
        })
      )
    )
  );
  const handler = previewCacheTask(inputFor(), transport);

  const { result: response, captured } = await runWithClock((entries) =>
    Effect.gen(function* () {
      const fiber = yield* handler(taskRequest()).pipe(
        Effect.forkChild({ startImmediately: true })
      );
      yield* awaitMint();
      yield* TestClock.adjust("19999 millis");
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(mintInterrupted).toBe(false);
      expect(sent).toEqual([]);
      expect(entries).toEqual([]);

      yield* TestClock.adjust("1 millis");
      return yield* Fiber.join(fiber);
    })
  );

  expect(response.status).toBe(500);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(mintInterrupted).toBe(true);
  expect(mints).toHaveLength(1);
  expect(sent).toEqual([]);
  expect(captured).toHaveLength(1);
  expect(captured[0]).toMatchObject({
    level: "Warn",
    message: ["Preview cache callback failed"],
    annotations: {
      event: "preview_cache_callback_failed",
      stage: "mint",
    },
  });
  expect(Object.keys(captured[0]?.annotations ?? {}).sort()).toEqual([
    "event",
    "stage",
  ]);
  expect(captured[0]?.cause.reasons).toEqual([]);
  expectNoSensitiveTelemetry(captured);
});

test("elapsed time spent minting reduces the 20 second budget left for send and aborts Request.signal", async () => {
  let sendStopped = false;
  const secretThrow = `transport-secret-${callbackUrl}-${mintedToken}`;
  const { transport, mints, sent, awaitMint, awaitSend } = recorder(
    signalWaitingSend(() => {
      sendStopped = true;
    }, secretThrow),
    () => Effect.sleep("12 seconds").pipe(Effect.as(Redacted.make(mintedToken)))
  );
  const handler = previewCacheTask(inputFor(), transport);

  const { result: response, captured } = await runWithClock((entries) =>
    Effect.gen(function* () {
      const fiber = yield* handler(taskRequest()).pipe(
        Effect.forkChild({ startImmediately: true })
      );
      yield* awaitMint();
      yield* TestClock.adjust("12 seconds");
      yield* awaitSend();
      expect(sent[0]?.signal.aborted).toBe(false);
      expect(sendStopped).toBe(false);

      yield* TestClock.adjust("7999 millis");
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(sent[0]?.signal.aborted).toBe(false);
      expect(sendStopped).toBe(false);
      expect(entries).toEqual([]);

      yield* TestClock.adjust("1 millis");
      return yield* Fiber.join(fiber);
    })
  );

  expect(response.status).toBe(500);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(mints).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.signal.aborted).toBe(true);
  expect(sendStopped).toBe(true);
  expect(captured).toHaveLength(1);
  expect(captured[0]).toMatchObject({
    level: "Warn",
    message: ["Preview cache callback failed"],
    annotations: {
      event: "preview_cache_callback_failed",
      stage: "send",
    },
  });
  expect(Object.keys(captured[0]?.annotations ?? {}).sort()).toEqual([
    "event",
    "stage",
  ]);
  expect(captured[0]?.cause.reasons).toEqual([]);
  expectNoSensitiveTelemetry(captured, [secretThrow]);
});

test("succeeds within the shared 20 second budget after auth and leaves no leaked timeout", async () => {
  const keyGate = Promise.withResolvers<CryptoKey>();
  const { transport, mints, sent, awaitMint, awaitSend } = recorder(
    () =>
      Effect.sleep("7999 millis").pipe(
        Effect.as(new Response(null, { status: 204 }))
      ),
    () => Effect.sleep("12 seconds").pipe(Effect.as(Redacted.make(mintedToken)))
  );
  const handler = previewCacheTask(inputFor(), {
    ...transport,
    keys: () => keyGate.promise,
  });

  const { result: response, captured } = await runWithClock(() =>
    Effect.gen(function* () {
      const fiber = yield* handler(taskRequest()).pipe(
        Effect.forkChild({ startImmediately: true })
      );
      yield* TestClock.adjust("15 seconds");
      expect(mints).toEqual([]);
      keyGate.resolve(signer.publicKey);
      yield* awaitMint();

      yield* TestClock.adjust("12 seconds");
      yield* awaitSend();
      yield* TestClock.adjust("7999 millis");
      const answer = yield* Fiber.join(fiber);
      yield* TestClock.adjust("60 seconds");
      return answer;
    })
  );

  expect(response.status).toBe(204);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(mints).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.signal.aborted).toBe(false);
  expect(captured).toEqual([]);
});

test("cancelling the fiber stops mint without sending and stops a signal-waiting send without logging an error", async () => {
  let mintInterrupted = false;
  const whileMinting = recorder(undefined, () =>
    Effect.never.pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          mintInterrupted = true;
        })
      )
    )
  );
  const mintRun = await runWithClock(() =>
    Effect.gen(function* () {
      const fiber = yield* previewCacheTask(
        inputFor(),
        whileMinting.transport
      )(taskRequest()).pipe(Effect.forkChild({ startImmediately: true }));
      yield* whileMinting.awaitMint();
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      yield* TestClock.adjust("30 seconds");
      return exit;
    })
  );
  expect(Exit.hasInterrupts(mintRun.result)).toBe(true);
  expect(mintInterrupted).toBe(true);
  expect(whileMinting.sent).toEqual([]);
  expect(mintRun.captured).toEqual([]);

  let sendStopped = false;
  const whileSending = recorder(
    signalWaitingSend(() => {
      sendStopped = true;
    })
  );
  const sendRun = await runWithClock(() =>
    Effect.gen(function* () {
      const fiber = yield* previewCacheTask(
        inputFor(),
        whileSending.transport
      )(taskRequest()).pipe(Effect.forkChild({ startImmediately: true }));
      yield* whileSending.awaitSend();
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      yield* TestClock.adjust("30 seconds");
      return exit;
    })
  );
  expect(Exit.hasInterrupts(sendRun.result)).toBe(true);
  expect(sendStopped).toBe(true);
  expect(whileSending.sent).toHaveLength(1);
  expect(whileSending.sent[0]?.signal.aborted).toBe(true);
  expect(sendRun.captured).toEqual([]);
});

test("aborting incoming Request.signal stops an in-flight send and prevents already-aborted tasks from delivering", async () => {
  let sendStopped = false;
  const { transport, mints, sent, awaitSend } = recorder(
    signalWaitingSend(() => {
      sendStopped = true;
    })
  );
  const handler = previewCacheTask(inputFor(), transport);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const preAborted = await runWithClock(() =>
    Effect.exit(handler(taskRequest({ signal: alreadyAborted.signal })))
  );
  expect(Exit.hasInterrupts(preAborted.result)).toBe(true);
  expect(mints).toEqual([]);
  expect(sent).toEqual([]);
  expect(preAborted.captured).toEqual([]);

  const incoming = new AbortController();
  const inFlight = await runWithClock(() =>
    Effect.gen(function* () {
      const fiber = yield* handler(
        taskRequest({ signal: incoming.signal })
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* awaitSend();
      incoming.abort();
      const exit = yield* Fiber.await(fiber);
      yield* TestClock.adjust("30 seconds");
      return exit;
    })
  );
  expect(Exit.hasInterrupts(inFlight.result)).toBe(true);
  expect(sendStopped).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.signal.aborted).toBe(true);
  expect(inFlight.captured).toEqual([]);
});

test("ignores late responses or rejections after timeout and delivers a subsequent task with 204", async () => {
  const lateResponse = Promise.withResolvers<Response>();
  const lateRejection = Promise.withResolvers<Response>();
  const lateSecret = `late-secret-${callbackUrl}-${mintedToken}`;
  let attempt = 0;
  const { transport, mints, sent, awaitSend } = recorder(() => {
    attempt += 1;
    if (attempt === 1) return Effect.tryPromise(() => lateResponse.promise);
    if (attempt === 2) return Effect.tryPromise(() => lateRejection.promise);
    return Effect.succeed(new Response(null, { status: 204 }));
  });
  const handler = previewCacheTask(inputFor(), transport);

  const { result, captured } = await runWithClock(() =>
    Effect.gen(function* () {
      const firstFiber = yield* handler(taskRequest()).pipe(
        Effect.forkChild({ startImmediately: true })
      );
      yield* awaitSend(1);
      yield* TestClock.adjust("20 seconds");
      const first = yield* Fiber.join(firstFiber);

      // A transport that ignores Request.signal and answers late cannot flip
      // the timed-out attempt or poison the handler for later tasks.
      lateResponse.resolve(new Response(null, { status: 204 }));
      yield* Effect.promise(() => Promise.resolve());
      yield* Effect.yieldNow;

      const secondFiber = yield* handler(taskRequest()).pipe(
        Effect.forkChild({ startImmediately: true })
      );
      yield* awaitSend(2);
      yield* TestClock.adjust("20 seconds");
      const second = yield* Fiber.join(secondFiber);

      lateRejection.reject(new Error(lateSecret));
      yield* Effect.promise(() => Promise.resolve());
      yield* Effect.yieldNow;

      const third = yield* handler(
        taskRequest({ body: JSON.stringify({ paths: ["/en-US/faq"] }) })
      );
      return { first, second, third };
    })
  );

  expect(result.first.status).toBe(500);
  expect(result.first.headers.get("cache-control")).toBe("private, no-store");
  expect(result.second.status).toBe(500);
  expect(result.second.headers.get("cache-control")).toBe("private, no-store");
  expect(result.third.status).toBe(204);
  expect(result.third.headers.get("cache-control")).toBe("private, no-store");
  expect(mints).toHaveLength(3);
  expect(sent).toHaveLength(3);
  expect(sent[0]?.signal.aborted).toBe(true);
  expect(sent[1]?.signal.aborted).toBe(true);
  expect(sent[2]?.signal.aborted).toBe(false);
  expect(captured).toHaveLength(2);
  for (const entry of captured) {
    expect(entry.annotations).toEqual({
      event: "preview_cache_callback_failed",
      stage: "send",
    });
  }
  expectNoSensitiveTelemetry(captured, [lateSecret]);
});

test("clears live timeout timers after fast success, failure, and cancellation", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const id = realSetTimeout(
      (...cbArgs: unknown[]) => {
        activeTimers.delete(id);
        callback(...cbArgs);
      },
      delay,
      ...args
    );
    activeTimers.add(id);
    return id;
  }) as typeof setTimeout);
  const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((
    id: ReturnType<typeof setTimeout>
  ) => {
    activeTimers.delete(id);
    realClearTimeout(id);
  }) as typeof clearTimeout);

  try {
    expect(
      (
        await run(
          previewCacheTask(inputFor(), recorder().transport),
          taskRequest()
        )
      ).status
    ).toBe(204);
    expect(activeTimers.size).toBe(0);

    expect(
      (
        await run(
          previewCacheTask(
            inputFor(),
            recorder(() => Effect.succeed(new Response(null, { status: 503 })))
              .transport
          ),
          taskRequest()
        )
      ).status
    ).toBe(500);
    expect(activeTimers.size).toBe(0);

    let stopped = false;
    const stalled = recorder(
      signalWaitingSend(() => {
        stopped = true;
      })
    );
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* previewCacheTask(
          inputFor(),
          stalled.transport
        )(taskRequest()).pipe(Effect.forkChild({ startImmediately: true }));
        yield* stalled.awaitSend();
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      })
    );
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(stopped).toBe(true);
    expect(activeTimers.size).toBe(0);
  } finally {
    setSpy.mockRestore();
    clearSpy.mockRestore();
    for (const id of activeTimers) realClearTimeout(id);
  }
});

test.each(["4", "5", "10"] as const)(
  "never acknowledges a failed or timed-out task based on retry count %s",
  async (retryCount) => {
    const cases: readonly [
      string,
      () => ReturnType<typeof recorder>,
      Record<string, unknown>,
      boolean,
    ][] = [
      [
        "mint timeout",
        () => recorder(undefined, () => Effect.never),
        { event: "preview_cache_callback_failed", stage: "mint" },
        true,
      ],
      [
        "send timeout",
        () => recorder(() => Effect.never),
        { event: "preview_cache_callback_failed", stage: "send" },
        true,
      ],
      [
        "non-204 response",
        () =>
          recorder(() => Effect.succeed(new Response(null, { status: 503 }))),
        {
          event: "preview_cache_callback_failed",
          stage: "response",
          status: 503,
        },
        false,
      ],
      [
        "redirected 204",
        () => recorder(() => Effect.succeed(redirected(204))),
        { event: "preview_cache_callback_failed", stage: "response" },
        false,
      ],
      [
        "302 redirect",
        () => recorder(() => Effect.succeed(Response.redirect(callbackUrl))),
        {
          event: "preview_cache_callback_failed",
          stage: "response",
          status: 302,
        },
        false,
      ],
    ];

    for (const [, makeRecorder, expectedAnnotations, needsTimeout] of cases) {
      const { transport, mints, sent, awaitMint } = makeRecorder();
      const handler = previewCacheTask(inputFor(), transport);
      const { result: response, captured } = await runWithClock(() =>
        Effect.gen(function* () {
          const fiber = yield* handler(
            taskRequest({
              headers: { "x-cloudtasks-taskretrycount": retryCount },
              body: JSON.stringify({ paths: ["/en-US/faq"] }),
            })
          ).pipe(Effect.forkChild({ startImmediately: true }));
          if (needsTimeout) {
            yield* awaitMint();
            yield* TestClock.adjust("20 seconds");
          }
          return yield* Fiber.join(fiber);
        })
      );
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(mints).toHaveLength(1);
      expect(sent.length).toBeLessThanOrEqual(1);
      expect(captured).toHaveLength(1);
      expect(captured[0]).toMatchObject({
        level: "Warn",
        message: ["Preview cache callback failed"],
        annotations: expectedAnnotations,
      });
      expect(captured[0]?.annotations).toEqual(expectedAnnotations);
      expect(captured[0]?.cause.reasons).toEqual([]);
      expectNoSensitiveTelemetry(captured);
    }

    const ok = recorder();
    const succeeded = await run(
      previewCacheTask(inputFor(), ok.transport),
      taskRequest({ headers: { "x-cloudtasks-taskretrycount": retryCount } })
    );
    expect(succeeded.status).toBe(204);
    expect(ok.sent).toHaveLength(1);
  }
);

test.each(["deadline", "disconnect"] as const)(
  "%s aborts the outbound request and settles before the transport finishes cleanup",
  async (trigger) => {
    const incoming = new AbortController();
    const aborted = Promise.withResolvers<void>();
    const joining = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cleaned = Promise.withResolvers<void>();
    const { sent, awaitSend, transport } = recorder((request) => {
      request.signal.addEventListener("abort", () => aborted.resolve(), {
        once: true,
      });
      return Effect.never.pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            joining.resolve();
            await aborted.promise;
            await release.promise;
            cleaned.resolve();
          })
        )
      );
    });
    const handler = previewCacheTask(inputFor(), transport);
    const { result, captured } = await runWithClock(() =>
      Effect.gen(function* () {
        const delivery = yield* handler(
          taskRequest({ signal: incoming.signal })
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* awaitSend();
        if (trigger === "deadline") {
          yield* TestClock.adjust("20 seconds");
        } else {
          incoming.abort();
        }
        yield* Effect.promise(() => joining.promise);
        yield* Effect.yieldNow;
        const observed = {
          aborted: sent[0]?.signal.aborted,
          settled: delivery.pollUnsafe() !== undefined,
        };
        // Always release the simulated transport, including on regression.
        aborted.resolve();
        release.resolve();
        yield* Effect.promise(() => cleaned.promise);
        return { observed, exit: yield* Fiber.await(delivery) };
      })
    );
    expect(result.observed).toEqual({ aborted: true, settled: true });
    expect(sent).toHaveLength(1);
    if (trigger === "deadline") {
      if (!Exit.isSuccess(result.exit))
        throw new Error("Missing retry response");
      expect(result.exit.value.status).toBe(500);
      expect(result.exit.value.headers.get("cache-control")).toBe(
        "private, no-store"
      );
      expect(captured).toHaveLength(1);
      expect(captured[0]?.annotations.stage).toBe("send");
    } else {
      expect(Exit.hasInterrupts(result.exit)).toBe(true);
      expect(captured).toEqual([]);
    }
    expectNoSensitiveTelemetry(captured);
  }
);

test("the mint deadline does not join delayed cleanup or start a late send", async () => {
  const joining = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<void>();
  const { transport, sent, awaitMint } = recorder(undefined, () =>
    Effect.never.pipe(
      Effect.onInterrupt(() =>
        Effect.promise(async () => {
          joining.resolve();
          await release.promise;
          cleaned.resolve();
        })
      )
    )
  );
  const handler = previewCacheTask(inputFor(), transport);
  const { result, captured } = await runWithClock(() =>
    Effect.gen(function* () {
      const delivery = yield* handler(taskRequest()).pipe(
        Effect.forkChild({ startImmediately: true })
      );
      yield* awaitMint();
      yield* TestClock.adjust("20 seconds");
      yield* Effect.promise(() => joining.promise);
      yield* Effect.yieldNow;
      const settled = delivery.pollUnsafe() !== undefined;
      release.resolve();
      yield* Effect.promise(() => cleaned.promise);
      return { settled, reply: yield* Fiber.join(delivery) };
    })
  );
  expect(result.settled).toBe(true);
  expect(result.reply.status).toBe(500);
  expect(result.reply.headers.get("cache-control")).toBe("private, no-store");
  expect(sent).toEqual([]);
  expect(captured).toHaveLength(1);
  expect(captured[0]?.annotations.stage).toBe("mint");
  expectNoSensitiveTelemetry(captured);
});

// A busy event loop can let the transport resume before the timer callback.
// Advance elapsed time inside the transport without waking the test timers.
for (const [arrival, minted, answered, expectedStage] of [
  [
    "a direct 204 just before the deadline",
    12_000_000_000n,
    19_999_999_999n,
    undefined,
  ],
  ["a token exactly at the deadline", 20_000_000_000n, 20_000_000_000n, "mint"],
  [
    "a direct 204 exactly at the deadline",
    12_000_000_000n,
    20_000_000_000n,
    "send",
  ],
  ["a direct 204 after the deadline", 18_000_000_000n, 20_250_000_000n, "send"],
] as const) {
  test(`checks the time on receipt of ${arrival} even if the timer is delayed`, async () => {
    let elapsed = 0n;
    const { transport, sent, mints } = recorder(
      () =>
        Effect.promise(async () => {
          elapsed = answered;
          return new Response(null, { status: 204 });
        }),
      () =>
        Effect.sync(() => {
          elapsed = minted;
          return Redacted.make(mintedToken);
        })
    );
    const handler = previewCacheTask(inputFor(), transport);
    const { result: response, captured } = await runWithClock(() =>
      Clock.clockWith((clock) =>
        handler(taskRequest()).pipe(
          Effect.provideService(Clock.Clock, {
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeMillis: clock.currentTimeMillis,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            monotonicTimeNanosUnsafe: () => elapsed,
            monotonicTimeNanos: Effect.sync(() => elapsed),
            sleep: (duration) => clock.sleep(duration),
          })
        )
      )
    );
    expect(mints).toHaveLength(1);
    expect(response.status).toBe(expectedStage ? 500 : 204);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    if (expectedStage === "mint") {
      expect(sent).toHaveLength(0);
    } else {
      expect(sent).toHaveLength(1);
      expect(sent[0]?.signal.aborted).toBe(expectedStage === "send");
    }
    expect(captured.map((entry) => entry.annotations.stage)).toEqual(
      expectedStage ? [expectedStage] : []
    );
    expectNoSensitiveTelemetry(captured);
  });
}
