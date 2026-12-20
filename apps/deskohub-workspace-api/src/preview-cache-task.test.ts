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
import { Data, Effect, Redacted } from "effect";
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
  });
};

/** A transport that records every call and answers with `answer`. */
const recorder = (
  answer: () => Effect.Effect<Response, unknown> = () =>
    Effect.succeed(new Response(null, { status: 204 })),
  mint: () => Effect.Effect<Redacted.Redacted<string>, unknown> = () =>
    Effect.succeed(Redacted.make(mintedToken))
) => {
  const mints: string[] = [];
  const sent: Request[] = [];
  const transport: PreviewCacheTaskTransport = {
    keys,
    mintIdToken: (audience) => {
      mints.push(audience);
      return mint();
    },
    send: (request) => {
      sent.push(request);
      return answer();
    },
  };
  return { transport, mints, sent };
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
