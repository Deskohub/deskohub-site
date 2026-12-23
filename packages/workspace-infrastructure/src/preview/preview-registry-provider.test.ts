import { describe, expect, jest, test } from "bun:test";
import { Credentials, GcpEnvironment } from "@alchemy.run/gcp";
import * as ArtifactRegistry from "@alchemy.run/gcp/ArtifactRegistry";
import {
  previewEnvironmentResources,
  previewImageRegistry,
  previewRegistryLogicalId,
  previewRegistryProps,
  previewRegistryStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { tryFindProviderByType } from "alchemy/Provider";
import * as Stack from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { runOnRealClock } from "../real-clock.test-utils";
import {
  artifactRegistryOrigin,
  type PreviewRegistryProvider,
  previewRegistryProvider,
} from "./preview-registry-provider";

runOnRealClock();

const prNumber = 1878;
const token = "synthetic-access-token";
const project = "deskohub-workspace-sandbox";
const region = "europe-west1";
const scope = { repositoryId: deskohubRepositoryId, prNumber };
const props = previewRegistryProps(scope);
const environmentId = previewEnvironmentResources(scope).environment_id;
const registry = previewImageRegistry(environmentId);

const parent = `projects/${project}/locations/${region}`;
const repositoryUrl = `${artifactRegistryOrigin}/v1/${registry.name}`;
const createUrl = `${artifactRegistryOrigin}/v1/${parent}/repositories?repositoryId=${registry.id}`;
const operation = `${parent}/operations/6f1c2d3e-0000-4000-8000-000000000001`;
const operationUrl = `${artifactRegistryOrigin}/v1/${operation}`;
const createTime = "2026-12-16T09:00:00.123456Z";

const labels = {
  ...props.labels,
  "alchemy-stack": "deskohubworkspacepreviewregistry",
  "alchemy-stage": environmentId,
  "alchemy-id": "previewimagerepository",
};

const createBody = {
  format: "DOCKER",
  mode: "STANDARD_REPOSITORY",
  labels,
  dockerConfig: { immutableTags: true },
  cleanupPolicyDryRun: false,
};

/** Fields a live repository may differ in. */
interface RepositoryDrift {
  readonly name?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly description?: string;
  readonly dockerConfig?: { readonly immutableTags: boolean };
  readonly kmsKeyName?: string;
  readonly tags?: Readonly<Record<string, string>>;
  readonly cleanupPolicies?: Readonly<Record<string, { readonly id: string }>>;
  readonly registryUri?: string;
  readonly vulnerabilityScanningConfig?: { readonly enablementConfig: string };
  readonly createTime?: string;
}

const liveRepository = (overrides: RepositoryDrift = {}) => ({
  name: registry.name,
  format: "DOCKER",
  mode: "STANDARD_REPOSITORY",
  labels,
  dockerConfig: { immutableTags: true },
  createTime,
  updateTime: createTime,
  registryUri: registry.registryUri,
  satisfiesPzi: true,
  vulnerabilityScanningConfig: {
    enablementState: "SCANNING_DISABLED",
    enablementStateReason: "API containerscanning.googleapis.com is disabled.",
  },
  ...overrides,
});

const notFound = {
  status: 404,
  body: {
    error: {
      code: 404,
      message: `Repository "${registry.id}" not found`,
      status: "NOT_FOUND",
    },
  },
};

const pendingOperation = {
  status: 200,
  body: {
    name: operation,
    metadata: {
      "@type":
        "type.googleapis.com/google.devtools.artifactregistry.v1.OperationMetadata",
    },
  },
};

const doneOperation = (
  repository: ReturnType<typeof liveRepository> = liveRepository()
) => ({
  status: 200,
  body: {
    name: operation,
    metadata: {
      "@type":
        "type.googleapis.com/google.devtools.artifactregistry.v1.OperationMetadata",
    },
    done: true,
    response: {
      "@type":
        "type.googleapis.com/google.devtools.artifactregistry.v1.Repository",
      ...repository,
    },
  },
});

interface Answer {
  readonly status: number;
  readonly body?: unknown;
  readonly raw?: string;
  readonly headers?: Record<string, string>;
}

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
  readonly redirect: RequestRedirect | undefined;
  readonly body?: unknown;
}

/** An answer the test releases itself. */
interface Deferred {
  readonly respond: () => Promise<Response>;
}

/**
 * Synthetic Google: answers each `METHOD url` from its queue, the last answer
 * repeating, and records every request and authorization in one log.
 */
const fakeGoogle = (
  script: Record<string, ReadonlyArray<Answer | Deferred>>,
  options: { readonly authorize?: () => Promise<boolean> } = {}
) => {
  const log: Array<Sent | "authorize"> = [];
  const queues = new Map(
    Object.entries(script).map(([key, answers]) => [key, [...answers]])
  );
  const request = async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const method = init.method ?? "GET";
    log.push({
      method,
      url,
      authorization: headers.get("authorization"),
      redirect: init.redirect,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const queue = queues.get(`${method} ${url}`) ?? [];
    const answer = queue.length > 1 ? queue.shift() : queue[0];
    if (answer === undefined) throw new Error(`unscripted ${method} ${url}`);
    if ("respond" in answer) return answer.respond();
    return new Response(answer.raw ?? JSON.stringify(answer.body ?? {}), {
      status: answer.status,
      headers: { "content-type": "application/json", ...answer.headers },
    });
  };
  const authorize = async () => {
    log.push("authorize");
    return options.authorize ? options.authorize() : true;
  };
  return { log, request, authorize };
};

const transport = (fake: ReturnType<typeof fakeGoogle>) => {
  const provider = previewRegistryProvider({
    prNumber,
    accessToken: Redacted.make(token),
    request: fake.request,
    authorize: fake.authorize,
  });
  if (provider === undefined) throw new Error("expected a transport");
  return provider;
};

/** A request as Effect's fetch client sends it for the provider. */
const call = (
  provider: PreviewRegistryProvider,
  method: string,
  url: string,
  options: {
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
  } = {}
) => {
  const headers = new Headers(options.headers);
  headers.set(
    "authorization",
    headers.get("authorization") ?? `Bearer ${token}`
  );
  if (options.body !== undefined)
    headers.set("content-type", "application/json");
  return provider.fetch(new URL(url), {
    method,
    headers,
    body:
      options.body === undefined
        ? undefined
        : new TextEncoder().encode(JSON.stringify(options.body)),
    signal: options.signal,
  });
};

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause
  );
  expect(error).toBeInstanceOf(Error);
  return error instanceof Error ? error.message : "";
};

/** Runs absence, create and completion; leaves the readback to the test. */
const createdTransport = async (
  done: Answer = doneOperation(),
  script: Record<string, ReadonlyArray<Answer>> = {}
) => {
  const fake = fakeGoogle({
    [`GET ${repositoryUrl}`]: [notFound],
    [`POST ${createUrl}`]: [pendingOperation],
    [`GET ${operationUrl}`]: [pendingOperation, done],
    ...script,
  });
  const provider = transport(fake);
  expect((await call(provider, "GET", repositoryUrl)).status).toBe(404);
  expect(
    (await call(provider, "POST", createUrl, { body: createBody })).status
  ).toBe(200);
  expect((await call(provider, "GET", operationUrl)).status).toBe(200);
  expect((await call(provider, "GET", operationUrl)).status).toBe(200);
  return { fake, provider };
};

const sent = (fake: ReturnType<typeof fakeGoogle>) =>
  fake.log.map((entry) =>
    entry === "authorize" ? entry : `${entry.method} ${entry.url}`
  );

describe("previewRegistryProvider inputs", () => {
  const valid = {
    prNumber,
    accessToken: Redacted.make(token),
    request: async () => new Response(),
    authorize: async () => true,
  };

  test.each([
    ["a zero PR", { prNumber: 0 }],
    ["a fractional PR", { prNumber: 1.5 }],
    ["a NaN PR", { prNumber: Number.NaN }],
    ["an unredacted token", { accessToken: token }],
    ["an empty token", { accessToken: Redacted.make("") }],
    ["an invalid bearer character", { accessToken: Redacted.make("ab,cd") }],
    ["an oversized token", { accessToken: Redacted.make("a".repeat(4097)) }],
    ["a token with a line break", { accessToken: Redacted.make("a\r\nb") }],
    ["no request", { request: undefined }],
    ["no authorization", { authorize: undefined }],
  ])("returns nothing for %s", (_, override) => {
    expect(
      previewRegistryProvider(Object.assign({}, valid, override))
    ).toBeUndefined();
  });
});

describe("previewRegistryProvider transport", () => {
  test("creates once after absence and confirms the exact readback", async () => {
    const { fake, provider } = await createdTransport(doneOperation(), {
      [`GET ${repositoryUrl}`]: [
        notFound,
        { status: 200, body: liveRepository() },
      ],
    });
    expect(provider.confirmed()).toBeUndefined();

    const readback = await call(provider, "GET", repositoryUrl);

    expect(readback.status).toBe(200);
    expect(await readback.json()).toEqual(liveRepository());
    expect(provider.confirmed()).toBe(createTime);
    expect(sent(fake)).toEqual([
      `GET ${repositoryUrl}`,
      "authorize",
      `POST ${createUrl}`,
      `GET ${operationUrl}`,
      `GET ${operationUrl}`,
      `GET ${repositoryUrl}`,
    ]);
    for (const entry of fake.log) {
      if (entry === "authorize") continue;
      expect(entry.authorization).toBe(`Bearer ${token}`);
      expect(entry.redirect).toBe("error");
    }
    expect(fake.log[2]).toMatchObject({ body: createBody });
  });

  test("accepts Request and string inputs the same as a URL", async () => {
    const fake = fakeGoogle({ [`GET ${repositoryUrl}`]: [notFound] });
    const provider = transport(fake);
    const headers = { authorization: `Bearer ${token}` };

    expect(
      (await provider.fetch(new Request(repositoryUrl, { headers }))).status
    ).toBe(404);
    expect((await provider.fetch(repositoryUrl, { headers })).status).toBe(404);
  });

  test("answers absence with a sanitized NOT_FOUND", async () => {
    const fake = fakeGoogle({ [`GET ${repositoryUrl}`]: [notFound] });
    const response = await call(transport(fake), "GET", repositoryUrl);

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(registry.id);
  });

  test.each([
    ["an owned repository", { status: 200, body: liveRepository() }],
    [
      "an unowned repository",
      { status: 200, body: liveRepository({ labels: props.labels }) },
    ],
    [
      "a forbidden read",
      {
        status: 403,
        body: { error: { code: 403, status: "PERMISSION_DENIED" } },
      },
    ],
    ["a server error", { status: 503, body: {} }],
    ["a bare 404", { status: 404, raw: "<html>Not Found</html>" }],
    [
      "a 404 of another kind",
      { status: 404, body: { error: { code: 404, status: "UNIMPLEMENTED" } } },
    ],
    [
      "a redirect",
      { status: 302, body: {}, headers: { location: "https://example.com" } },
    ],
  ])(
    "refuses for good when the pre-create read finds %s",
    async (_, answer) => {
      const fake = fakeGoogle({
        [`GET ${repositoryUrl}`]: [answer],
        [`POST ${createUrl}`]: [pendingOperation],
      });
      const provider = transport(fake);

      await refusal(call(provider, "GET", repositoryUrl));
      await refusal(call(provider, "POST", createUrl, { body: createBody }));
      await refusal(call(provider, "GET", repositoryUrl));

      expect(sent(fake)).toEqual([`GET ${repositoryUrl}`]);
      expect(provider.confirmed()).toBeUndefined();
    }
  );

  test("refuses a create before absence is seen", async () => {
    const fake = fakeGoogle({ [`POST ${createUrl}`]: [pendingOperation] });

    await refusal(
      call(transport(fake), "POST", createUrl, { body: createBody })
    );

    expect(fake.log).toEqual([]);
  });

  test.each([
    ["denies", async () => false],
    ["fails", async () => Promise.reject(new Error("no"))],
  ])("never creates when authorization %s", async (_, authorize) => {
    const fake = fakeGoogle(
      {
        [`GET ${repositoryUrl}`]: [notFound],
        [`POST ${createUrl}`]: [pendingOperation],
      },
      { authorize }
    );
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);

    await refusal(call(provider, "POST", createUrl, { body: createBody }));
    await refusal(call(provider, "GET", repositoryUrl));

    expect(sent(fake)).toEqual([`GET ${repositoryUrl}`, "authorize"]);
  });

  test("an authorization still pending at the deadline closes the provider without a POST", async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<boolean>();
    const fake = fakeGoogle(
      {
        [`GET ${repositoryUrl}`]: [notFound],
        [`POST ${createUrl}`]: [pendingOperation],
      },
      {
        authorize: () => {
          started.resolve();
          return gate.promise;
        },
      }
    );
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);
    jest.useFakeTimers();
    try {
      let finished = false;
      const pending = refusal(
        call(provider, "POST", createUrl, { body: createBody })
      ).then(() => {
        finished = true;
      });
      await started.promise;
      jest.advanceTimersByTime(29_999);
      await Promise.resolve();
      expect(finished).toBe(false);
      jest.advanceTimersByTime(1);
      await pending;
      gate.resolve(true);
      await refusal(call(provider, "GET", repositoryUrl));
      expect(sent(fake)).toEqual([`GET ${repositoryUrl}`, "authorize"]);
      expect(provider.confirmed()).toBeUndefined();
    } finally {
      jest.useRealTimers();
      gate.resolve(false);
    }
  });

  test("sends one create when attempts are simultaneous", async () => {
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [notFound],
      [`POST ${createUrl}`]: [pendingOperation],
    });
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);

    const attempts = await Promise.allSettled([
      call(provider, "POST", createUrl, { body: createBody }),
      call(provider, "POST", createUrl, { body: createBody }),
    ]);

    expect(attempts.every(({ status }) => status === "rejected")).toBe(true);
    expect(sent(fake).filter((line) => line.startsWith("POST"))).toEqual([]);
  });

  test("never sends a second create after the first", async () => {
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [notFound],
      [`POST ${createUrl}`]: [pendingOperation],
    });
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);
    await call(provider, "POST", createUrl, { body: createBody });

    await refusal(call(provider, "POST", createUrl, { body: createBody }));

    expect(sent(fake).filter((line) => line.startsWith("POST"))).toHaveLength(
      1
    );
  });

  test.each([
    [
      "a Conflict",
      { status: 409, body: { error: { code: 409, status: "ALREADY_EXISTS" } } },
    ],
    ["a bad request", { status: 400, body: { error: { code: 400 } } }],
    [
      "a failed operation",
      {
        status: 200,
        body: {
          name: operation,
          done: true,
          error: { code: 6, message: "exists" },
        },
      },
    ],
    [
      "an operation elsewhere",
      {
        status: 200,
        body: { name: operation.replace(region, "us-central1") },
      },
    ],
    [
      "a completed create of another repository",
      doneOperation(liveRepository({ name: `${parent}/repositories/other` })),
    ],
    [
      "a completed create without a time",
      doneOperation(liveRepository({ createTime: undefined })),
    ],
  ])("refuses everything after %s", async (_, answer) => {
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [
        notFound,
        { status: 200, body: liveRepository() },
      ],
      [`POST ${createUrl}`]: [answer],
    });
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);

    await refusal(call(provider, "POST", createUrl, { body: createBody }));
    await refusal(call(provider, "GET", repositoryUrl));
    await refusal(call(provider, "GET", operationUrl));

    expect(sent(fake)).toEqual([
      `GET ${repositoryUrl}`,
      "authorize",
      `POST ${createUrl}`,
    ]);
    expect(provider.confirmed()).toBeUndefined();
  });

  test.each([
    ["a description", { ...createBody, description: "x" }],
    ["mutable tags", { ...createBody, dockerConfig: { immutableTags: false } }],
    ["a KMS key", { ...createBody, kmsKeyName: "k" }],
    ["another label", { ...createBody, labels: { ...labels, extra: "x" } }],
    [
      "another owner",
      { ...createBody, labels: { ...labels, "alchemy-stage": "wp-000000-1" } },
    ],
    ["a remote mode", { ...createBody, mode: "REMOTE_REPOSITORY" }],
  ])("refuses a create body with %s", async (_, body) => {
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [notFound],
      [`POST ${createUrl}`]: [pendingOperation],
    });
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);

    await refusal(call(provider, "POST", createUrl, { body }));

    expect(sent(fake)).toEqual([`GET ${repositoryUrl}`]);
  });

  test.each([
    [
      "another repository",
      createUrl.replace(registry.id, "wp-000000-1-images"),
    ],
    ["another region", createUrl.replace(region, "us-central1")],
    [
      "another project",
      createUrl.replace(project, "deskohub-workspace-production"),
    ],
    ["an extra query", `${createUrl}&validateOnly=true`],
    [
      "another host",
      createUrl.replace(artifactRegistryOrigin, "https://example.com"),
    ],
    [
      "a regional host",
      createUrl.replace(
        artifactRegistryOrigin,
        `https://artifactregistry.${region}.rep.googleapis.com`
      ),
    ],
  ])("refuses a create aimed at %s", async (_, url) => {
    const fake = fakeGoogle({ [`GET ${repositoryUrl}`]: [notFound] });
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);

    await refusal(call(provider, "POST", url, { body: createBody }));

    expect(sent(fake)).toEqual([`GET ${repositoryUrl}`]);
  });

  test.each([
    ["PATCH", repositoryUrl],
    ["DELETE", repositoryUrl],
    ["GET", `${repositoryUrl}:getIamPolicy`],
    ["POST", `${repositoryUrl}:setIamPolicy`],
    ["GET", `${artifactRegistryOrigin}/v1/${parent}/repositories`],
    ["GET", `${repositoryUrl}?fields=name`],
  ])("refuses %s %s without sending it", async (method, url) => {
    const fake = fakeGoogle({});

    await refusal(call(transport(fake), method, url, { body: {} }));

    expect(fake.log).toEqual([]);
  });

  test.each([
    ["another token", { authorization: "Bearer other-token" }],
    ["no token", { authorization: "" }],
    ["another quota project", { "x-goog-user-project": "elsewhere" }],
  ])("refuses a provider request with %s", async (_, headers) => {
    const fake = fakeGoogle({ [`GET ${repositoryUrl}`]: [notFound] });

    await refusal(call(transport(fake), "GET", repositoryUrl, { headers }));

    expect(fake.log).toEqual([]);
  });

  test("accepts the sandbox as quota project", async () => {
    const fake = fakeGoogle({ [`GET ${repositoryUrl}`]: [notFound] });
    const response = await call(transport(fake), "GET", repositoryUrl, {
      headers: { "x-goog-user-project": project },
    });
    expect(response.status).toBe(404);
  });

  test("refuses an operation read before the create returned one", async () => {
    const fake = fakeGoogle({ [`GET ${repositoryUrl}`]: [notFound] });
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);

    await refusal(call(provider, "GET", operationUrl));

    expect(sent(fake)).toEqual([`GET ${repositoryUrl}`]);
  });

  test("refuses polling past the provider's own budget", async () => {
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [notFound],
      [`POST ${createUrl}`]: [pendingOperation],
      [`GET ${operationUrl}`]: [pendingOperation],
    });
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);
    await call(provider, "POST", createUrl, { body: createBody });
    for (let poll = 0; poll < 150; poll++) {
      await call(provider, "GET", operationUrl);
    }

    await refusal(call(provider, "GET", operationUrl));

    expect(sent(fake)).toHaveLength(153);
  });

  test("refuses an operation that changes its name while polled", async () => {
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [notFound],
      [`POST ${createUrl}`]: [pendingOperation],
      [`GET ${operationUrl}`]: [
        { status: 200, body: { name: `${operation}0` } },
      ],
    });
    const provider = transport(fake);
    await call(provider, "GET", repositoryUrl);
    await call(provider, "POST", createUrl, { body: createBody });

    await refusal(call(provider, "GET", operationUrl));
    await refusal(call(provider, "GET", operationUrl));

    expect(
      sent(fake).filter((line) => line === `GET ${operationUrl}`)
    ).toHaveLength(1);
  });

  test.each([
    ["another creation time", { createTime: "2026-12-16T09:00:01Z" }],
    ["another label", { labels: { ...labels, extra: "x" } }],
    ["missing ownership", { labels: props.labels }],
    ["a description", { description: "changed" }],
    ["mutable tags", { dockerConfig: { immutableTags: false } }],
    ["a KMS key", { kmsKeyName: "k" }],
    ["resource tags", { tags: { "env/x": "y" } }],
    ["cleanup policies", { cleanupPolicies: { keep: { id: "keep" } } }],
    [
      "another registry URI",
      { registryUri: "europe-west1-docker.pkg.dev/x/y" },
    ],
    [
      "scanning turned off",
      { vulnerabilityScanningConfig: { enablementConfig: "DISABLED" } },
    ],
  ])("refuses a readback with %s", async (_, overrides) => {
    const { fake, provider } = await createdTransport(doneOperation(), {
      [`GET ${repositoryUrl}`]: [
        notFound,
        { status: 200, body: liveRepository(overrides) },
        { status: 200, body: liveRepository() },
      ],
    });

    await refusal(call(provider, "GET", repositoryUrl));
    await refusal(call(provider, "GET", repositoryUrl));

    expect(provider.confirmed()).toBeUndefined();
    expect(sent(fake).at(-1)).toBe(`GET ${repositoryUrl}`);
    expect(sent(fake)).toHaveLength(6);
  });

  test("refuses a readback that is still missing", async () => {
    const { provider } = await createdTransport(doneOperation(), {
      [`GET ${repositoryUrl}`]: [notFound],
    });

    await refusal(call(provider, "GET", repositoryUrl));

    expect(provider.confirmed()).toBeUndefined();
  });

  test("withdraws confirmation when a later readback drifts", async () => {
    const { provider } = await createdTransport(doneOperation(), {
      [`GET ${repositoryUrl}`]: [
        notFound,
        { status: 200, body: liveRepository() },
        { status: 200, body: liveRepository() },
        { status: 200, body: liveRepository({ description: "x" }) },
      ],
    });

    await call(provider, "GET", repositoryUrl);
    await call(provider, "GET", repositoryUrl);
    expect(provider.confirmed()).toBe(createTime);

    await refusal(call(provider, "GET", repositoryUrl));
    expect(provider.confirmed()).toBeUndefined();
  });

  test("refuses an oversized answer", async () => {
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [
        {
          status: 404,
          raw: JSON.stringify({ ...notFound.body, pad: "x".repeat(70_000) }),
        },
      ],
    });

    await refusal(call(transport(fake), "GET", repositoryUrl));
  });

  test("refuses when the provider abandons a request", async () => {
    let aborted = false;
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [
        { respond: () => new Promise<Response>(() => undefined) },
      ],
    });
    const provider = transport(fake);
    const controller = new AbortController();
    const pending = call(provider, "GET", repositoryUrl, {
      signal: controller.signal,
    }).catch((error) => {
      aborted = true;
      throw error;
    });

    controller.abort();
    await refusal(pending);

    expect(aborted).toBe(true);
    await refusal(call(provider, "GET", repositoryUrl));
  });

  test("refuses a request while another is in flight", async () => {
    const received = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [
        {
          respond: () => {
            received.resolve();
            return pending.promise;
          },
        },
      ],
    });
    const provider = transport(fake);
    const first = call(provider, "GET", repositoryUrl);
    await received.promise;
    await refusal(call(provider, "GET", repositoryUrl));
    pending.resolve(
      new Response(JSON.stringify(notFound.body), { status: 404 })
    );
    await refusal(first);
    expect(fake.log).toHaveLength(1);
  });

  test("never carries the token or Google's answer in a refusal", async () => {
    const secret = "google-said-something-private";
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [
        { status: 403, body: { error: { code: 403, message: secret } } },
      ],
    });

    const message = await refusal(call(transport(fake), "GET", repositoryUrl));

    expect(message).not.toContain(token);
    expect(message).not.toContain(secret);
  });
});

describe("previewRegistryProvider under the Alchemy provider", () => {
  const session = { note: () => Effect.void };
  const environment = Layer.succeed(
    GcpEnvironment,
    Effect.succeed({ accessToken: Redacted.make(token), project, region })
  );
  const credentials = (accessToken: string) =>
    Layer.succeed(
      Credentials,
      Effect.succeed({
        accessToken: Redacted.make(accessToken),
        projectId: project,
      })
    );

  /** Plans a read and applies a create, as a first deploy does. */
  const deploy = async (
    provider: PreviewRegistryProvider,
    identity: string = token
  ) => {
    const program = Effect.gen(function* () {
      const found = yield* tryFindProviderByType<ArtifactRegistry.Repository>(
        ArtifactRegistry.Repository.Type
      );
      if (Option.isNone(found)) throw new Error("expected the provider");
      const repository = found.value;
      if (repository.read === undefined) throw new Error("expected a read");
      const read = repository.read({
        id: previewRegistryLogicalId,
        fqn: previewRegistryLogicalId,
        instanceId: "inst-1",
        olds: props,
        output: undefined,
      });
      const reconcile = repository.reconcile({
        id: previewRegistryLogicalId,
        fqn: previewRegistryLogicalId,
        instanceId: "inst-1",
        news: props,
        olds: undefined,
        output: undefined,
        session,
        bindings: [],
      });
      const fiber = yield* Effect.forkChild(
        Effect.exit(Effect.all({ read, output: reconcile }, { concurrency: 1 }))
      );
      // The provider polls on its own clock; our transport answers in real time.
      for (let step = 0; step < 400; step++) {
        if (fiber.pollUnsafe() !== undefined) break;
        yield* TestClock.adjust("1 second");
        yield* Effect.promise(
          () => new Promise((resolve) => setTimeout(resolve, 1))
        );
      }
      return yield* Fiber.join(fiber);
    });
    return Effect.runPromise(
      program.pipe(
        Effect.provide(
          Layer.mergeAll(
            ArtifactRegistry.RepositoryProvider(),
            TestClock.layer()
          ).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                environment,
                credentials(identity),
                FetchHttpClient.layer
              )
            )
          )
        ),
        Effect.provideService(FetchHttpClient.Fetch, provider.fetch),
        Effect.provideService(Stage, environmentId),
        Effect.provideService(Stack.Stack, {
          name: previewRegistryStack,
          stage: environmentId,
          resources: {},
          bindings: {},
          actions: {},
        })
      )
    );
  };

  test("carries a first deploy through exactly the scripted requests", async () => {
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [
        notFound,
        notFound,
        { status: 200, body: liveRepository() },
      ],
      [`POST ${createUrl}`]: [pendingOperation],
      [`GET ${operationUrl}`]: [pendingOperation, doneOperation()],
    });
    const provider = transport(fake);

    const exit = await deploy(provider);

    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause));
    expect(exit.value.read).toBeUndefined();
    expect(exit.value.output).toMatchObject({
      name: registry.name,
      repositoryId: registry.id,
      project,
      location: region,
      immutableTags: true,
      labels: props.labels,
      createTime,
    });
    expect(sent(fake)).toEqual([
      `GET ${repositoryUrl}`,
      `GET ${repositoryUrl}`,
      "authorize",
      `POST ${createUrl}`,
      `GET ${operationUrl}`,
      `GET ${operationUrl}`,
      `GET ${repositoryUrl}`,
    ]);
    expect(fake.log[3]).toMatchObject({ body: createBody });
    expect(provider.confirmed()).toBe(createTime);
  });

  test("stops the provider adopting after a Conflict", async () => {
    const fake = fakeGoogle({
      [`GET ${repositoryUrl}`]: [
        notFound,
        notFound,
        { status: 200, body: liveRepository() },
      ],
      [`POST ${createUrl}`]: [
        {
          status: 409,
          body: { error: { code: 409, status: "ALREADY_EXISTS" } },
        },
      ],
    });
    const provider = transport(fake);

    const exit = await deploy(provider);

    expect(Exit.isFailure(exit)).toBe(true);
    expect(sent(fake)).toEqual([
      `GET ${repositoryUrl}`,
      `GET ${repositoryUrl}`,
      "authorize",
      `POST ${createUrl}`,
    ]);
    expect(provider.confirmed()).toBeUndefined();
  });

  test("sends nothing when the provider holds another identity", async () => {
    const fake = fakeGoogle({ [`GET ${repositoryUrl}`]: [notFound] });
    const provider = transport(fake);

    const exit = await deploy(provider, "synthetic-other-token");

    expect(Exit.isFailure(exit)).toBe(true);
    expect(fake.log).toEqual([]);
  });
});
