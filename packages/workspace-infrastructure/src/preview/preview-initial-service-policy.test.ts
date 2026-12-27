import { describe, expect, test } from "bun:test";
import type * as IAM from "@alchemy.run/gcp/IAM";
import {
  previewEnvironmentResources,
  previewFrontendPool,
  previewInitialServiceGrantLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { runOnRealClock } from "../real-clock.test-utils";
import { previewFoundationPolicy } from "./preview-foundation-policy";
import {
  etagOf,
  freshEtag,
  type PolicyBody,
  permutations,
  policyFetch,
  withMemberProvider,
} from "./preview-foundation-policy.test-utils";
import {
  type PreviewInitialServicePolicy,
  previewInitialServicePolicy,
} from "./preview-initial-service-policy";

runOnRealClock();

const prNumber = 1878;
const deploymentId = "dpl_Synthetic1878";

const resourcesOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });

const location = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const runHost = "https://run.googleapis.com/v2";
const iamHost = "https://iam.googleapis.com/v1";
const versionQuery = "?options.requestedPolicyVersion=3";

type Resource = "api" | "tasks" | "scheduler" | "frontend";

/** Names, members and request URLs of one PR's four policies. */
const contractOf = (pr: number, deployment: string) => {
  const resources = resourcesOf(pr);
  const accounts = resources.service_accounts;
  const names = {
    api: `${location}/services/${resources.services.api}`,
    tasks: `${location}/services/${resources.services["tasks-worker"]}`,
    scheduler: `${location}/services/${resources.services["scheduler-worker"]}`,
    frontend: `projects/deskohub-workspace-sandbox/serviceAccounts/${accounts["frontend-invoker"]}`,
  } satisfies Record<Resource, string>;
  const base = (resource: Resource) =>
    `${resource === "frontend" ? iamHost : runHost}/${names[resource]}`;
  const principal = `principal://iam.googleapis.com/${previewFrontendPool}/subject/${deployment}`;
  const grants = {
    PreviewEnvironmentApiInvoker: {
      kind: "run.service",
      name: names.api,
      role: "roles/run.invoker",
      member: `serviceAccount:${accounts["frontend-invoker"]}`,
    },
    PreviewEnvironmentTasksWorkerInvoker: {
      kind: "run.service",
      name: names.tasks,
      role: "roles/run.invoker",
      member: `serviceAccount:${accounts["tasks-invoker"]}`,
    },
    PreviewEnvironmentSchedulerWorkerInvoker: {
      kind: "run.service",
      name: names.scheduler,
      role: "roles/run.invoker",
      member: `serviceAccount:${accounts["scheduler-invoker"]}`,
    },
    PreviewEnvironmentFrontendWorkloadIdentity: {
      kind: "iam.serviceAccount",
      name: names.frontend,
      role: "roles/iam.workloadIdentityUser",
      member: principal,
    },
  } as const satisfies Record<string, IAM.MemberProps>;
  return {
    accounts,
    names,
    principal,
    grants,
    get: (resource: Resource) =>
      `${base(resource)}:getIamPolicy${versionQuery}`,
    set: (resource: Resource) => `${base(resource)}:setIamPolicy`,
  };
};

const contract = contractOf(prNumber, deploymentId);
type GrantId = keyof typeof contract.grants;
// In the policy's target order: the services, then the frontend.
const grantIds = [
  "PreviewEnvironmentTasksWorkerInvoker",
  "PreviewEnvironmentSchedulerWorkerInvoker",
  "PreviewEnvironmentApiInvoker",
  "PreviewEnvironmentFrontendWorkloadIdentity",
] as const satisfies ReadonlyArray<GrantId>;

const parents = {
  api: "PreviewEnvironmentApi",
  tasks: "PreviewEnvironmentTasksWorker",
  scheduler: "PreviewEnvironmentSchedulerWorker",
  frontend: "PreviewEnvironmentAccountFrontendInvoker",
} satisfies Record<Resource, string>;
const resourceOf = {
  PreviewEnvironmentApiInvoker: "api",
  PreviewEnvironmentTasksWorkerInvoker: "tasks",
  PreviewEnvironmentSchedulerWorkerInvoker: "scheduler",
  PreviewEnvironmentFrontendWorkloadIdentity: "frontend",
} as const satisfies Record<GrantId, Resource>;
const resources = [
  "api",
  "tasks",
  "scheduler",
  "frontend",
] as const satisfies ReadonlyArray<Resource>;

interface Call {
  readonly resource: Resource;
  readonly kind: "get" | "set";
  readonly index: number;
}

/**
 * Synthetic Google IAM for the four resources at any URLs: each starts
 * empty at `freshEtag`, every accepted set moves it to a new etag at
 * version 1, and `answer` may replace any response.
 */
const syntheticGoogle = (
  options: {
    readonly urls?: typeof contract;
    readonly initial?: Partial<Record<Resource, PolicyBody>>;
    readonly answer?: (
      call: Call,
      normal: PolicyBody
    ) => PolicyBody | { status: number; text: string } | undefined;
  } = {}
) => {
  const urls = options.urls ?? contract;
  const fresh: PolicyBody = { etag: freshEtag };
  const policies = {
    api: options.initial?.api ?? fresh,
    tasks: options.initial?.tasks ?? fresh,
    scheduler: options.initial?.scheduler ?? fresh,
    frontend: options.initial?.frontend ?? fresh,
  } satisfies Record<Resource, PolicyBody>;
  const written: Partial<Record<Resource, string>> = {};
  const counts = new Map<string, number>();
  const log: Array<{ method: string; url: string; body: string }> = [];
  let writes = 0;
  const handle = (request: { url: string; method: string; body: string }) => {
    log.push({ ...request });
    const route = resources
      .flatMap((r) => [
        [r, "get", urls.get(r)] as const,
        [r, "set", urls.set(r)] as const,
      ])
      .find(([, , url]) => url === request.url);
    if (route === undefined) return { status: 404, text: "{}" };
    const [resource, kind] = route;
    const key = `${resource} ${kind}`;
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    let normal = policies[resource];
    if (kind === "set") {
      const sent: PolicyBody = JSON.parse(request.body).policy;
      if (sent.etag !== normal.etag) return { status: 409, text: "{}" };
      writes += 1;
      written[resource] = etagOf(`service-write-${writes}`);
      normal = {
        version: 1,
        etag: written[resource],
        bindings: sent.bindings ?? [],
      };
    }
    const answer = options.answer?.({ resource, kind, index }, normal);
    if (answer !== undefined && "status" in answer) return answer;
    const body = answer ?? normal;
    if (kind === "set") policies[resource] = body;
    return { status: 200, text: JSON.stringify(body) };
  };
  return { handle, log, written };
};

interface Prepared {
  readonly parentId: string;
  readonly logicalId: string | undefined;
  readonly body: string | undefined;
}

/**
 * Creates each grant as Alchemy's apply does for a create: the provider
 * reads the resolved identity first, then reconciles.
 */
const createGrants = (
  fetch: typeof globalThis.fetch,
  props: ReadonlyArray<readonly [string, IAM.MemberProps]>
) =>
  withMemberProvider(fetch, (provider) =>
    Effect.gen(function* () {
      for (const [id, news] of props) {
        const read = provider.read;
        if (read === undefined) throw new Error("expected a provider read");
        const observed = yield* read({
          id,
          fqn: id,
          instanceId: `instance-${id}`,
          olds: news,
          output: undefined,
        });
        if (observed !== undefined) throw new Error("expected no grant yet");
        yield* provider.reconcile({
          id,
          fqn: id,
          instanceId: `instance-${id}`,
          news,
          olds: undefined,
          output: undefined,
          session: { note: () => Effect.void },
          bindings: [],
        });
      }
    })
  );

const serviceDeploy = (options: Parameters<typeof syntheticGoogle>[0] = {}) => {
  const policy = previewInitialServicePolicy({ prNumber, deploymentId });
  const google = syntheticGoogle(options);
  const prepared: Prepared[] = [];
  const fetch = policyFetch(policy, google, prepared);
  return {
    policy,
    google,
    prepared,
    fetch,
    create: (ids: ReadonlyArray<GrantId>) =>
      createGrants(
        fetch,
        ids.map((id) => [id, contract.grants[id]] as const)
      ),
    createProps: (props: ReadonlyArray<readonly [string, IAM.MemberProps]>) =>
      createGrants(fetch, props),
  };
};

const text = (policy: PolicyBody) => JSON.stringify(policy);

const get = (resource: Resource) => ({
  url: contract.get(resource),
  method: resource === "frontend" ? "POST" : "GET",
  body: "",
});

const set = (resource: Resource, policy: PolicyBody) => ({
  url: contract.set(resource),
  method: "POST",
  body: JSON.stringify({ policy }),
});

const bindingOf = (id: GrantId) => ({
  role: contract.grants[id].role,
  members: [contract.grants[id].member],
});

/** Reads `resource` fresh and accepts `response`. */
const read = (
  policy: PreviewInitialServicePolicy,
  resource: Resource,
  response: PolicyBody
) => readText(policy, resource, text(response));

/** Reads `resource` and accepts a raw response text. */
const readText = (
  policy: PreviewInitialServicePolicy,
  resource: Resource,
  response: string
) => policy.prepare(get(resource))?.accept(response);

/** Writes and reads back one grant directly. */
const grant = (
  policy: PreviewInitialServicePolicy,
  id: GrantId,
  to: string
) => {
  const resource = resourceOf[id];
  expect(read(policy, resource, { etag: freshEtag })).toBe(true);
  const step = policy.prepare(
    set(resource, { etag: freshEtag, bindings: [bindingOf(id)] })
  );
  expect(step).toEqual({
    parentId: parents[resource],
    logicalId: id,
    body: JSON.stringify({
      policy: { etag: freshEtag, bindings: [bindingOf(id)] },
    }),
    accept: expect.any(Function),
  });
  const stored = { version: 1, etag: to, bindings: [bindingOf(id)] } as const;
  expect(step?.accept(text(stored))).toBe(true);
  expect(read(policy, resource, stored)).toBe(true);
};

const expectPoisoned = (policy: PreviewInitialServicePolicy) => {
  expect(policy.prepare(get("api"))).toBeUndefined();
  expect(policy.confirmed()).toBeUndefined();
};

describe("previewInitialServicePolicy inputs", () => {
  test.each([0, -1, 1.5, Number.NaN, 1e10])("throws for PR %p", (pr) => {
    expect(() =>
      previewInitialServicePolicy({ prNumber: pr, deploymentId })
    ).toThrow();
  });

  test.each([
    "",
    "dpl_",
    "dpl_*",
    "dpl_a/b",
    "*",
    `${deploymentId}/extra`,
    "prj_Synthetic",
    ` ${deploymentId}`,
  ])("throws for deployment ID %p", (id) => {
    expect(() =>
      previewInitialServicePolicy({ prNumber, deploymentId: id })
    ).toThrow();
  });

  test("lists the stack's grant logical IDs in target order", () => {
    expect(previewInitialServiceGrantLogicalIds).toEqual(grantIds);
  });
});

describe("previewInitialServicePolicy requests", () => {
  test("prepares each resource's read without a grant or body", () => {
    for (const resource of resources) {
      const policy = previewInitialServicePolicy({ prNumber, deploymentId });
      const step = policy.prepare(get(resource));
      expect(step).toEqual({
        parentId: parents[resource],
        accept: expect.any(Function),
      });
      expect(step?.accept(text({ etag: freshEtag }))).toBe(true);
    }
  });

  const other = contractOf(1879, deploymentId);
  const sameSha = contractOf(1879, "dpl_Synthetic1879");
  test.each([
    ["another PR's service", other.get("api"), "GET"],
    ["another PR's frontend invoker", other.get("frontend"), "POST"],
    ["a same-SHA PR's frontend invoker", sameSha.get("frontend"), "POST"],
    [
      "the regional Cloud Run host",
      contract
        .get("api")
        .replace(
          "https://run.googleapis.com",
          "https://run.europe-west1.rep.googleapis.com"
        ),
      "GET",
    ],
    [
      "the legacy regional host",
      contract
        .get("api")
        .replace(
          "https://run.googleapis.com",
          "https://europe-west1-run.googleapis.com"
        ),
      "GET",
    ],
    ["Cloud Run v1", contract.get("api").replace("/v2/", "/v1/"), "GET"],
    [
      "the project number",
      contract.get("api").replace("deskohub-workspace-sandbox", "759037106024"),
      "GET",
    ],
    [
      "another region",
      contract.get("api").replace("europe-west1", "us-central1"),
      "GET",
    ],
    [
      "the project policy",
      "https://cloudresourcemanager.googleapis.com/v3/projects/deskohub-workspace-sandbox:getIamPolicy",
      "POST",
    ],
    [
      "the PR's api account",
      contract
        .get("frontend")
        .replace(contract.accounts["frontend-invoker"], contract.accounts.api),
      "POST",
    ],
    ["policy version 1", contract.get("api").replace("=3", "=1"), "GET"],
    ["no version", contract.get("api").replace(versionQuery, ""), "GET"],
    ["an extra query", `${contract.get("api")}&alt=json`, "GET"],
    ["a wrong service read method", contract.get("api"), "POST"],
    ["a wrong account read method", contract.get("frontend"), "GET"],
  ])("refuses %s", (_, url, method) => {
    const policy = previewInitialServicePolicy({ prNumber, deploymentId });
    expect(policy.prepare({ url, method, body: "" })).toBeUndefined();
    expectPoisoned(policy);
  });

  test("refuses a read with a body or an extra field", () => {
    const withBody = previewInitialServicePolicy({ prNumber, deploymentId });
    expect(withBody.prepare({ ...get("api"), body: "{}" })).toBeUndefined();
    expectPoisoned(withBody);
    const extra = previewInitialServicePolicy({ prNumber, deploymentId });
    const withHeaders = { ...get("api"), headers: {} };
    expect(extra.prepare(withHeaders)).toBeUndefined();
    expectPoisoned(extra);
  });

  test("allows one request at a time", () => {
    const policy = previewInitialServicePolicy({ prNumber, deploymentId });
    const first = policy.prepare(get("api"));
    expect(first).toBeDefined();
    expect(policy.prepare(get("tasks"))).toBeUndefined();
    expect(first?.accept(text({ etag: freshEtag }))).toBe(false);
    expectPoisoned(policy);
  });
});

describe("previewInitialServicePolicy fresh reads", () => {
  test.each([
    [
      "a foreign invoker",
      {
        etag: freshEtag,
        bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }],
      },
    ],
    [
      "the expected grant already",
      {
        etag: freshEtag,
        bindings: [bindingOf("PreviewEnvironmentApiInvoker")],
      },
    ],
    [
      "a conditional binding",
      {
        etag: freshEtag,
        version: 3,
        bindings: [
          {
            ...bindingOf("PreviewEnvironmentApiInvoker"),
            condition: { expression: "true" },
          },
        ],
      },
    ],
    ["version 3", { etag: freshEtag, version: 3 }],
    ["audit configs", { etag: freshEtag, auditConfigs: [] }],
    ["a non-canonical etag", { etag: "ACAB=" }],
    ["a numeric etag", { etag: 7 }],
    ["no etag", {}],
  ] as const)("refuses %s", (_, body) => {
    const policy = previewInitialServicePolicy({ prNumber, deploymentId });
    expect(read(policy, "api", body)).toBe(false);
    expectPoisoned(policy);
  });

  test("refuses non-JSON", () => {
    const policy = previewInitialServicePolicy({ prNumber, deploymentId });
    expect(readText(policy, "frontend", "<html>")).toBe(false);
    expectPoisoned(policy);
  });

  test("refuses a later read that drifted", () => {
    const policy = previewInitialServicePolicy({ prNumber, deploymentId });
    expect(read(policy, "api", { etag: freshEtag })).toBe(true);
    expect(read(policy, "api", { etag: freshEtag })).toBe(true);
    expect(read(policy, "api", { etag: etagOf("other") })).toBe(false);
    expectPoisoned(policy);
  });
});

describe("previewInitialServicePolicy writes", () => {
  const fresh = (resource: Resource) => {
    const policy = previewInitialServicePolicy({ prNumber, deploymentId });
    expect(read(policy, resource, { etag: freshEtag })).toBe(true);
    return policy;
  };

  test("refuses a write before the fresh read", () => {
    const policy = previewInitialServicePolicy({ prNumber, deploymentId });
    expect(
      policy.prepare(
        set("api", {
          etag: freshEtag,
          bindings: [bindingOf("PreviewEnvironmentApiInvoker")],
        })
      )
    ).toBeUndefined();
    expectPoisoned(policy);
  });

  const api = bindingOf("PreviewEnvironmentApiInvoker");
  const frontend = bindingOf("PreviewEnvironmentFrontendWorkloadIdentity");
  test.each([
    ["a stale etag", "api", { etag: etagOf("stale"), bindings: [api] }],
    [
      "a version change",
      "api",
      { etag: freshEtag, version: 1, bindings: [api] },
    ],
    [
      "another service's invoker",
      "api",
      {
        etag: freshEtag,
        bindings: [bindingOf("PreviewEnvironmentTasksWorkerInvoker")],
      },
    ],
    [
      "allUsers",
      "api",
      {
        etag: freshEtag,
        bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }],
      },
    ],
    [
      "allAuthenticatedUsers",
      "api",
      {
        etag: freshEtag,
        bindings: [
          { role: "roles/run.invoker", members: ["allAuthenticatedUsers"] },
        ],
      },
    ],
    [
      "an extra member",
      "api",
      {
        etag: freshEtag,
        bindings: [
          {
            role: "roles/run.invoker",
            members: [
              ...api.members,
              contract.grants.PreviewEnvironmentTasksWorkerInvoker.member,
            ],
          },
        ],
      },
    ],
    [
      "another role",
      "api",
      { etag: freshEtag, bindings: [{ ...api, role: "roles/run.developer" }] },
    ],
    [
      "an extra binding",
      "api",
      {
        etag: freshEtag,
        bindings: [api, { role: "roles/run.viewer", members: api.members }],
      },
    ],
    [
      "a conditional grant",
      "api",
      {
        etag: freshEtag,
        version: 3,
        bindings: [{ ...api, condition: { expression: "true" } }],
      },
    ],
    [
      "audit configs",
      "api",
      { etag: freshEtag, bindings: [api], auditConfigs: [] },
    ],
    ["an empty policy", "api", { etag: freshEtag, bindings: [] }],
    [
      "the service grant on the account",
      "frontend",
      { etag: freshEtag, bindings: [api] },
    ],
    [
      "the frontend grant on a service",
      "api",
      { etag: freshEtag, bindings: [frontend] },
    ],
    [
      "another deployment",
      "frontend",
      {
        etag: freshEtag,
        bindings: [
          {
            ...frontend,
            members: [contractOf(prNumber, "dpl_Other").principal],
          },
        ],
      },
    ],
    [
      "a same-SHA PR's deployment",
      "frontend",
      {
        etag: freshEtag,
        bindings: [
          {
            ...frontend,
            members: [contractOf(1879, "dpl_Synthetic1879").principal],
          },
        ],
      },
    ],
    [
      "the whole pool",
      "frontend",
      {
        etag: freshEtag,
        bindings: [
          {
            ...frontend,
            members: [
              `principalSet://iam.googleapis.com/${previewFrontendPool}/*`,
            ],
          },
        ],
      },
    ],
    [
      "a wildcard subject",
      "frontend",
      {
        etag: freshEtag,
        bindings: [
          {
            ...frontend,
            members: [
              `principal://iam.googleapis.com/${previewFrontendPool}/subject/*`,
            ],
          },
        ],
      },
    ],
    [
      "two deployments",
      "frontend",
      {
        etag: freshEtag,
        bindings: [
          {
            ...frontend,
            members: [
              ...frontend.members,
              contractOf(prNumber, "dpl_Other").principal,
            ],
          },
        ],
      },
    ],
    [
      "token creation",
      "frontend",
      {
        etag: freshEtag,
        bindings: [
          { ...frontend, role: "roles/iam.serviceAccountTokenCreator" },
        ],
      },
    ],
  ] as const)("refuses %s", (_, resource, body) => {
    const policy = fresh(resource);
    expect(policy.prepare(set(resource, body))).toBeUndefined();
    expectPoisoned(policy);
  });

  test("refuses a wrong method, a malformed body and a second write", () => {
    const wrongMethod = fresh("api");
    expect(
      wrongMethod.prepare({
        ...set("api", { etag: freshEtag, bindings: [api] }),
        method: "PATCH",
      })
    ).toBeUndefined();
    expectPoisoned(wrongMethod);

    const malformed = fresh("api");
    expect(
      malformed.prepare({ ...set("api", {}), body: "not json" })
    ).toBeUndefined();
    expectPoisoned(malformed);

    const extra = fresh("api");
    expect(
      extra.prepare({
        ...set("api", {}),
        body: JSON.stringify({
          policy: { etag: freshEtag, bindings: [api] },
          updateMask: "bindings",
        }),
      })
    ).toBeUndefined();
    expectPoisoned(extra);

    const twice = previewInitialServicePolicy({ prNumber, deploymentId });
    grant(twice, "PreviewEnvironmentApiInvoker", etagOf("a1"));
    expect(
      twice.prepare(
        set("api", { etag: etagOf("a1"), version: 1, bindings: [api] })
      )
    ).toBeUndefined();
    expectPoisoned(twice);
  });

  test.each([
    ["a reused etag", { version: 1, etag: freshEtag, bindings: [api] }],
    ["other bindings", { version: 1, etag: etagOf("a1"), bindings: [] }],
    [
      "an extra field",
      { version: 1, etag: etagOf("a1"), bindings: [api], auditConfigs: [] },
    ],
    ["a non-canonical etag", { version: 1, etag: "ACAB=", bindings: [api] }],
  ] as const)("refuses a write reply with %s", (_, reply) => {
    const policy = fresh("api");
    const step = policy.prepare(
      set("api", { etag: freshEtag, bindings: [api] })
    );
    expect(step?.accept(text(reply))).toBe(false);
    expectPoisoned(policy);
  });

  test("refuses a readback that differs from the write reply", () => {
    const policy = fresh("api");
    const step = policy.prepare(
      set("api", { etag: freshEtag, bindings: [api] })
    );
    expect(
      step?.accept(text({ version: 1, etag: etagOf("a1"), bindings: [api] }))
    ).toBe(true);
    expect(
      read(policy, "api", { version: 1, etag: etagOf("a2"), bindings: [api] })
    ).toBe(false);
    expectPoisoned(policy);
  });

  test("a single-use accept refuses replay", () => {
    const policy = fresh("api");
    const step = policy.prepare(
      set("api", { etag: freshEtag, bindings: [api] })
    );
    const reply = text({ version: 1, etag: etagOf("a1"), bindings: [api] });
    expect(step?.accept(reply)).toBe(true);
    expect(step?.accept(reply)).toBe(false);
    expectPoisoned(policy);
  });
});

describe("previewInitialServicePolicy confirmation", () => {
  test("waits for every grant's readback", () => {
    const policy = previewInitialServicePolicy({ prNumber, deploymentId });
    for (const [index, id] of grantIds.entries()) {
      expect(policy.confirmed()).toBeUndefined();
      grant(policy, id, etagOf(`g${index}`));
    }
    expect(policy.confirmed()).toEqual(
      Object.fromEntries(grantIds.map((id, index) => [id, etagOf(`g${index}`)]))
    );
  });

  test("waits for the last readback", () => {
    const policy = previewInitialServicePolicy({ prNumber, deploymentId });
    for (const id of grantIds.slice(0, 3)) grant(policy, id, etagOf(id));
    expect(read(policy, "frontend", { etag: freshEtag })).toBe(true);
    const step = policy.prepare(
      set("frontend", {
        etag: freshEtag,
        bindings: [bindingOf("PreviewEnvironmentFrontendWorkloadIdentity")],
      })
    );
    expect(
      step?.accept(
        text({
          version: 1,
          etag: etagOf("f"),
          bindings: [bindingOf("PreviewEnvironmentFrontendWorkloadIdentity")],
        })
      )
    ).toBe(true);
    expect(policy.confirmed()).toBeUndefined();
  });
});

describe("previewInitialServicePolicy under the Alchemy IAM.Member provider", () => {
  test("confirms every ordering of the four grants", async () => {
    for (const order of permutations(grantIds)) {
      const deploy = serviceDeploy();
      const exit = await deploy.create(order);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(deploy.policy.confirmed()).toEqual(
        Object.fromEntries(
          grantIds.map((id) => [
            id,
            deploy.google.written[resourceOf[id]] ?? "",
          ])
        )
      );
      // A pre-create read, the provider's read, its one write and a readback.
      expect(
        deploy.prepared.map((step) => step.logicalId ?? step.parentId)
      ).toEqual(
        order.flatMap((id) => {
          const parent = parents[resourceOf[id]];
          return [parent, parent, id, parent];
        })
      );
      for (const [index, entry] of deploy.google.log.entries()) {
        expect(entry.body).toBe(deploy.prepared[index]?.body ?? "");
      }
    }
  });

  test("sends the provider's exact requests", async () => {
    const deploy = serviceDeploy();
    const exit = await deploy.create([
      "PreviewEnvironmentApiInvoker",
      "PreviewEnvironmentFrontendWorkloadIdentity",
    ]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(
      deploy.google.log.map(({ method, url }) => `${method} ${url}`)
    ).toEqual([
      `GET ${contract.get("api")}`,
      `GET ${contract.get("api")}`,
      `POST ${contract.set("api")}`,
      `GET ${contract.get("api")}`,
      `POST ${contract.get("frontend")}`,
      `POST ${contract.get("frontend")}`,
      `POST ${contract.set("frontend")}`,
      `POST ${contract.get("frontend")}`,
    ]);
    expect(contract.get("api")).toBe(
      `https://run.googleapis.com/v2/projects/deskohub-workspace-sandbox/locations/europe-west1/services/${resourcesOf(prNumber).services.api}:getIamPolicy?options.requestedPolicyVersion=3`
    );
    expect(JSON.parse(deploy.google.log[2]?.body ?? "")).toEqual({
      policy: {
        etag: freshEtag,
        bindings: [bindingOf("PreviewEnvironmentApiInvoker")],
      },
    });
    expect(JSON.parse(deploy.google.log[6]?.body ?? "")).toEqual({
      policy: {
        etag: freshEtag,
        bindings: [
          {
            role: "roles/iam.workloadIdentityUser",
            members: [
              `principal://iam.googleapis.com/projects/759037106024/locations/global/workloadIdentityPools/workspace-vercel-deployments/subject/${deploymentId}`,
            ],
          },
        ],
      },
    });
    expect(deploy.policy.confirmed()).toBeUndefined();
  });

  test("confirms only non-sensitive etags by grant ID", async () => {
    const deploy = serviceDeploy();
    expect(Exit.isSuccess(await deploy.create(grantIds))).toBe(true);
    const confirmed = deploy.policy.confirmed();
    expect(Object.keys(confirmed ?? {})).toEqual([...grantIds]);
    const serialized = JSON.stringify(confirmed);
    expect(serialized).not.toContain(deploymentId);
    expect(serialized).not.toContain("serviceAccount:");
    expect(Object.isFrozen(confirmed)).toBe(true);
  });

  test("a later provider read of a confirmed grant changes nothing", async () => {
    const deploy = serviceDeploy();
    expect(Exit.isSuccess(await deploy.create(grantIds))).toBe(true);
    const before = deploy.policy.confirmed();
    const exit = await withMemberProvider(
      deploy.fetch,
      (provider) =>
        provider.read?.({
          id: "PreviewEnvironmentApiInvoker",
          fqn: "PreviewEnvironmentApiInvoker",
          instanceId: "instance",
          olds: contract.grants.PreviewEnvironmentApiInvoker,
          output: contract.grants.PreviewEnvironmentApiInvoker,
        }) ?? Effect.die("expected a provider read")
    );
    expect(Exit.isSuccess(exit) && exit.value).toEqual(
      contract.grants.PreviewEnvironmentApiInvoker
    );
    expect(deploy.policy.confirmed()).toEqual(before);
  });

  const failing = async (
    options: Parameters<typeof syntheticGoogle>[0],
    order: ReadonlyArray<GrantId> = grantIds
  ) => {
    const deploy = serviceDeploy(options);
    const exit = await deploy.create(order);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(deploy.policy.confirmed()).toBeUndefined();
    return deploy;
  };

  const apiFirst = [
    "PreviewEnvironmentApiInvoker",
    "PreviewEnvironmentTasksWorkerInvoker",
    "PreviewEnvironmentSchedulerWorkerInvoker",
    "PreviewEnvironmentFrontendWorkloadIdentity",
  ] as const satisfies ReadonlyArray<GrantId>;

  test("writes nothing to a service that is already public", async () => {
    const deploy = await failing(
      {
        initial: {
          api: {
            etag: etagOf("old"),
            bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }],
          },
        },
      },
      apiFirst
    );
    expect(deploy.google.log).toEqual([
      { method: "GET", url: contract.get("api"), body: "" },
    ]);
  });

  test("writes nothing to an account that already trusts a deployment", async () => {
    const deploy = await failing(
      {
        initial: {
          frontend: {
            etag: etagOf("old"),
            bindings: [bindingOf("PreviewEnvironmentFrontendWorkloadIdentity")],
          },
        },
      },
      ["PreviewEnvironmentFrontendWorkloadIdentity"]
    );
    expect(deploy.google.log.map(({ url }) => url)).toEqual([
      contract.get("frontend"),
    ]);
  });

  test("stops at a policy that drifts between the reads", async () => {
    const deploy = await failing(
      {
        answer: ({ resource, kind, index }, normal) =>
          resource === "api" && kind === "get" && index === 1
            ? { ...normal, etag: etagOf("drift") }
            : undefined,
      },
      apiFirst
    );
    expect(
      deploy.google.log.some(({ url }) => url.endsWith(":setIamPolicy"))
    ).toBe(false);
  });

  test("never retries through an etag conflict", async () => {
    const deploy = await failing({
      answer: ({ kind }) =>
        kind === "set" ? { status: 409, text: "{}" } : undefined,
    });
    expect(
      deploy.google.log.filter(({ url }) => url.endsWith(":setIamPolicy"))
    ).toHaveLength(1);
    expect(deploy.google.log).toHaveLength(3);
  });

  test("stops when the readback lost the write", async () => {
    const deploy = await failing(
      {
        answer: ({ resource, kind, index }) =>
          resource === "api" && kind === "get" && index === 2
            ? { etag: etagOf("lost") }
            : undefined,
      },
      apiFirst
    );
    expect(deploy.google.log).toHaveLength(4);
  });

  test("stops when a write reply adds another member", async () => {
    await failing({
      answer: ({ kind }, normal) =>
        kind === "set"
          ? {
              ...normal,
              bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }],
            }
          : undefined,
    });
  });

  test("refuses another PR's grants at the same SHA", async () => {
    const sameSha = contractOf(1879, deploymentId);
    for (const id of grantIds) {
      const deploy = serviceDeploy({ urls: sameSha });
      const exit = await deploy.createProps([[id, sameSha.grants[id]]]);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(deploy.google.log).toEqual([]);
      expect(deploy.policy.confirmed()).toBeUndefined();
    }
  });

  test.each([
    [
      "another deployment",
      {
        ...contract.grants.PreviewEnvironmentFrontendWorkloadIdentity,
        member: contractOf(prNumber, "dpl_Other").principal,
      },
    ],
    [
      "the whole pool",
      {
        ...contract.grants.PreviewEnvironmentFrontendWorkloadIdentity,
        member: `principalSet://iam.googleapis.com/${previewFrontendPool}/*`,
      },
    ],
    [
      "a public service",
      { ...contract.grants.PreviewEnvironmentApiInvoker, member: "allUsers" },
    ],
    [
      "the worker invoker on the api",
      {
        ...contract.grants.PreviewEnvironmentApiInvoker,
        member: contract.grants.PreviewEnvironmentTasksWorkerInvoker.member,
      },
    ],
    [
      "another role",
      {
        ...contract.grants.PreviewEnvironmentApiInvoker,
        role: "roles/run.developer",
      },
    ],
  ] as const)("writes nothing for %s", async (_, props) => {
    const deploy = serviceDeploy();
    const exit = await deploy.createProps([["Foreign", props]]);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(
      deploy.google.log.some(({ url }) => url.endsWith(":setIamPolicy"))
    ).toBe(false);
    expect(deploy.policy.confirmed()).toBeUndefined();
  });

  test("project-wide grants send nothing", async () => {
    const deploy = serviceDeploy();
    const exit = await deploy.createProps([
      [
        "Project",
        {
          kind: "project",
          name: "deskohub-workspace-sandbox",
          role: "roles/run.invoker",
          member: contract.grants.PreviewEnvironmentApiInvoker.member,
        },
      ],
    ]);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(deploy.google.log).toEqual([]);
  });
});

describe("shared direct grant rules", () => {
  test("the foundation policy refuses the service policy's requests", () => {
    const foundation = previewFoundationPolicy(prNumber);
    expect(foundation.prepare(get("frontend"))).toBeUndefined();
    const service = previewInitialServicePolicy({ prNumber, deploymentId });
    expect(
      service.prepare({
        url: "https://iam.googleapis.com/v1/projects/deskohub-workspace-sandbox/serviceAccounts/x:getIamPolicy?options.requestedPolicyVersion=3",
        method: "POST",
        body: "",
      })
    ).toBeUndefined();
  });

  test("two deployments of one PR get distinct, independent policies", () => {
    const first = previewInitialServicePolicy({ prNumber, deploymentId });
    const second = previewInitialServicePolicy({
      prNumber,
      deploymentId: "dpl_Other",
    });
    grant(first, "PreviewEnvironmentFrontendWorkloadIdentity", etagOf("x"));
    expect(read(second, "frontend", { etag: freshEtag })).toBe(true);
    expect(
      second.prepare(
        set("frontend", {
          etag: freshEtag,
          bindings: [bindingOf("PreviewEnvironmentFrontendWorkloadIdentity")],
        })
      )
    ).toBeUndefined();
  });
});
