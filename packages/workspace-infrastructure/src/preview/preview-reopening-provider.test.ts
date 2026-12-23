import { describe, expect, test } from "bun:test";
import type * as IAM from "@alchemy.run/gcp/IAM";
import {
  previewEnvironmentResources,
  previewFrontendPool,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { runOnRealClock } from "../real-clock.test-utils";
import {
  etagOf,
  type PolicyBody,
  reconcileGrants,
  withMemberProvider,
} from "./preview-foundation-policy.test-utils";
import {
  type PreviewAdmissionStep,
  type PreviewReopeningRequest,
  previewReopeningProvider,
} from "./preview-reopening-provider";

runOnRealClock();

const prNumber = 1878;
const deploymentId = "dpl_Synthetic1878";
// The token the installed provider's test environment sends.
const token = "synthetic-access-token";
const project = "projects/deskohub-workspace-sandbox";
const location = `${project}/locations/europe-west1`;
const runHost = "https://run.googleapis.com/v2";
const iamHost = "https://iam.googleapis.com/v1";
const versionQuery = "?options.requestedPolicyVersion=3";
const runInvoker = "roles/run.invoker";
const workloadIdentityUser = "roles/iam.workloadIdentityUser";
/** The step's empty policy etag, as read after revocation. */
const policyEtag = etagOf("revoked");

type Resource = "api" | "frontend";
const resourceOf = {
  "api-access": "api",
  "frontend-access": "frontend",
} as const satisfies Record<PreviewAdmissionStep, Resource>;
const steps = ["api-access", "frontend-access"] as const;

interface Grant {
  readonly id: string;
  readonly props: IAM.MemberProps;
}

/** One PR's policy URLs and the grants its preview could hold. */
const contractOf = (pr: number, deployment = deploymentId) => {
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });
  const accounts = resources.service_accounts;
  const names = {
    api: `${location}/services/${resources.services.api}`,
    tasks: `${location}/services/${resources.services["tasks-worker"]}`,
    frontend: `${project}/serviceAccounts/${accounts["frontend-invoker"]}`,
  };
  const base = (resource: Resource) =>
    `${resource === "frontend" ? iamHost : runHost}/${names[resource]}`;
  const principal = `principal://iam.googleapis.com/${previewFrontendPool}/subject/${deployment}`;
  const grants = {
    "api-access": {
      id: "PreviewEnvironmentApiInvoker",
      props: {
        kind: "run.service",
        name: names.api,
        role: runInvoker,
        member: `serviceAccount:${accounts["frontend-invoker"]}`,
      },
    },
    "frontend-access": {
      id: "PreviewEnvironmentFrontendWorkloadIdentity",
      props: {
        kind: "iam.serviceAccount",
        name: names.frontend,
        role: workloadIdentityUser,
        member: principal,
      },
    },
  } as const satisfies Record<PreviewAdmissionStep, Grant>;
  const others = {
    tasksInvoker: {
      id: "PreviewEnvironmentTasksWorkerInvoker",
      props: {
        kind: "run.service",
        name: names.tasks,
        role: runInvoker,
        member: `serviceAccount:${accounts["tasks-invoker"]}`,
      },
    },
    queueEnqueuer: {
      id: "PreviewEnvironmentQueueCacheInvalidationEnqueuerApi",
      props: {
        kind: "cloudtasks.queue",
        name: `${location}/queues/${resources.queues["workspace-cache-invalidation"]}`,
        role: "roles/cloudtasks.enqueuer",
        member: `serviceAccount:${accounts.api}`,
      },
    },
    workerOnApi: {
      id: "PreviewEnvironmentApiInvoker",
      props: {
        kind: "run.service",
        name: names.api,
        role: runInvoker,
        member: `serviceAccount:${accounts.worker}`,
      },
    },
  } as const satisfies Record<string, Grant>;
  return {
    grants,
    others,
    get: (resource: Resource) =>
      `${base(resource)}:getIamPolicy${versionQuery}`,
    set: (resource: Resource) => `${base(resource)}:setIamPolicy`,
  };
};

const contract = contractOf(prNumber);
const sibling = contractOf(prNumber + 1);

interface Call {
  readonly resource: Resource;
  readonly kind: "get" | "set";
  readonly index: number;
}
type Answer = { readonly status: number; readonly text: string };

/**
 * Synthetic Google IAM for both PRs' reopening resources: each starts empty
 * at `policyEtag`, every set under the current etag moves it to a new etag,
 * a stale one conflicts, and `answer` may replace this PR's responses.
 */
const syntheticGoogle = (
  options: {
    readonly initial?: Partial<Record<Resource, PolicyBody>>;
    readonly answer?: (
      call: Call,
      normal: PolicyBody
    ) => PolicyBody | Answer | undefined;
  } = {}
) => {
  const routes = [contract, sibling].flatMap((urls, pr) =>
    (["api", "frontend"] as const).flatMap((resource) => [
      { pr, resource, kind: "get" as const, url: urls.get(resource) },
      { pr, resource, kind: "set" as const, url: urls.set(resource) },
    ])
  );
  const policies = new Map<string, PolicyBody>();
  for (const { pr, resource } of routes)
    policies.set(
      `${pr} ${resource}`,
      (pr === 0 && options.initial?.[resource]) || {
        version: 1,
        etag: policyEtag,
      }
    );
  const log: Array<{ method: string; url: string; body: string }> = [];
  const counts = new Map<string, number>();
  let writes = 0;
  const request = async (url: string, init: RequestInit) => {
    const body = await new Request(url, init).text();
    log.push({ method: String(init.method), url, body });
    const route = routes.find((entry) => entry.url === url);
    if (!route) return Response.json({}, { status: 404 });
    const { pr, resource, kind } = route;
    const key = `${pr} ${resource}`;
    const countKey = `${key} ${kind}`;
    const index = counts.get(countKey) ?? 0;
    counts.set(countKey, index + 1);
    let normal = policies.get(key) ?? {};
    if (kind === "set") {
      const sent: PolicyBody = JSON.parse(body).policy;
      if (sent.etag !== normal.etag)
        return Response.json(
          { error: { code: 409, status: "ABORTED" } },
          { status: 409 }
        );
      writes += 1;
      normal = {
        version: 1,
        etag: etagOf(`reopen-write-${writes}`),
        bindings: sent.bindings ?? [],
      };
    }
    const answer =
      pr === 0
        ? options.answer?.({ resource, kind, index }, normal)
        : undefined;
    if (answer !== undefined && "status" in answer)
      return new Response(answer.text, { status: answer.status });
    const sent = answer ?? normal;
    if (kind === "set") policies.set(key, sent);
    return Response.json(sent);
  };
  const policy = (resource: Resource, pr = 0) =>
    policies.get(`${pr} ${resource}`);
  return { request, log, policy };
};

const inputOf = (
  step: PreviewAdmissionStep,
  request: PreviewReopeningRequest["request"],
  authorize: PreviewReopeningRequest["authorize"]
): PreviewReopeningRequest => ({
  prNumber,
  deploymentId,
  step,
  policyEtag,
  accessToken: Redacted.make(token),
  request,
  authorize,
});

const setup = (
  step: PreviewAdmissionStep,
  options: Parameters<typeof syntheticGoogle>[0] & {
    readonly allowed?: (id: string) => Promise<boolean>;
  } = {}
) => {
  const google = syntheticGoogle(options);
  const asked: string[] = [];
  const provider = previewReopeningProvider(
    inputOf(step, google.request, async (id) => {
      asked.push(id);
      return options.allowed ? options.allowed(id) : true;
    })
  );
  if (!provider) throw new Error("expected a provider");
  const reconcile = (grants: ReadonlyArray<Grant>) =>
    reconcileGrants(
      provider.fetch,
      grants.map((g) => [g.id, g.props] as const)
    ).then(Exit.isSuccess);
  const send = (url: string, init: RequestInit = {}) =>
    provider.fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${token}` },
    });
  return { google, asked, provider, reconcile, send };
};

/** The provider's own read of a grant, as Alchemy's apply asks for it. */
const readGrant = (fetch: typeof globalThis.fetch, grant: Grant) =>
  withMemberProvider(fetch, ({ read }) =>
    read
      ? read({
          id: grant.id,
          fqn: grant.id,
          instanceId: "instance",
          olds: grant.props,
          output: undefined,
        })
      : Effect.die("The installed provider reads")
  ).then((exit) => (Exit.isSuccess(exit) ? exit.value : exit));

const readOf = (resource: Resource) => ({
  // Cloud Run reads with GET; IAM service accounts read with an empty POST.
  method: resource === "api" ? "GET" : "POST",
  url: contract.get(resource),
  body: "",
});

/** The provider's read request of `resource`, as fetch init. */
const readInit = (resource: Resource): RequestInit =>
  resource === "api" ? { method: "GET" } : { method: "POST", body: "" };

describe.each(steps)("previewReopeningProvider %s", (step) => {
  const resource = resourceOf[step];
  const grant = contract.grants[step];
  const other: Grant =
    contract.grants[step === "api-access" ? "frontend-access" : "api-access"];

  test("restores the one grant with the installed provider's exact requests", async () => {
    const { google, asked, provider, reconcile } = setup(step);
    expect(provider.planned()).toBe(false);
    expect(provider.confirmed()).toBeUndefined();
    expect(await reconcile([grant])).toBe(true);

    // Read, write one member under the revoked etag, read back.
    const [read, write, back] = google.log;
    expect(google.log).toHaveLength(3);
    expect(read).toEqual(readOf(resource));
    expect(back).toEqual(read);
    expect(write?.method).toBe("POST");
    expect(write?.url).toBe(contract.set(resource));
    expect(JSON.parse(write?.body ?? "")).toEqual({
      policy: {
        version: 1,
        etag: policyEtag,
        bindings: [{ role: grant.props.role, members: [grant.props.member] }],
      },
    });

    expect(asked).toEqual([grant.id]);
    const etag = String(google.policy(resource)?.etag);
    expect(etag).not.toBe(policyEtag);
    expect(provider.confirmed()).toBe(etag);
    expect(provider.planned()).toBe(false);
    // Nothing touched the other step's policy or the sibling PR.
    expect(google.policy(resource === "api" ? "frontend" : "api")).toEqual({
      version: 1,
      etag: policyEtag,
    });
    expect(google.policy(resource, 1)).toEqual({
      version: 1,
      etag: policyEtag,
    });
  });

  test("lets the provider read its grant before and after the write", async () => {
    const { google, provider, reconcile } = setup(step);
    expect(await readGrant(provider.fetch, grant)).toBeUndefined();
    expect(await reconcile([grant])).toBe(true);
    expect(await readGrant(provider.fetch, grant)).toEqual(grant.props);
    expect(google.log).toHaveLength(5);
    expect(provider.confirmed()).toBe(String(google.policy(resource)?.etag));
  });

  test("is planned only after reading the empty policy, before apply", async () => {
    const { provider, reconcile, send } = setup(step);
    expect(provider.planned()).toBe(false);
    const answer = await send(contract.get(resource), readInit(resource));
    expect(answer.status).toBe(200);
    expect(provider.planned()).toBe(true);
    expect(provider.confirmed()).toBeUndefined();
    expect(await reconcile([grant])).toBe(true);
    expect(provider.planned()).toBe(false);
  });

  const refusals: Array<
    [string, Parameters<typeof setup>[1], ReadonlyArray<Grant>, number, number]
  > = [
    [
      "a grant that is still present",
      {
        initial: {
          [resource]: {
            version: 1,
            etag: policyEtag,
            bindings: [
              { role: grant.props.role, members: [grant.props.member] },
            ],
          },
        },
      },
      [grant],
      1,
      0,
    ],
    [
      "a previously present unrelated grant",
      {
        initial: {
          [resource]: {
            version: 1,
            etag: policyEtag,
            bindings: [{ role: "roles/viewer", members: ["user:x@y.z"] }],
          },
        },
      },
      [grant],
      1,
      0,
    ],
    [
      "an empty policy at another etag",
      { initial: { [resource]: { version: 1, etag: etagOf("drift") } } },
      [grant],
      1,
      0,
    ],
    [
      "a write answered at the revoked etag",
      {
        answer: (call, normal) =>
          call.kind === "set" ? { ...normal, etag: policyEtag } : undefined,
      },
      [grant],
      2,
      1,
    ],
    [
      "a write answered with drifted bindings",
      {
        answer: (call, normal) =>
          call.kind === "set"
            ? {
                ...normal,
                bindings: [{ role: grant.props.role, members: ["user:x@y.z"] }],
              }
            : undefined,
      },
      [grant],
      2,
      1,
    ],
    [
      "a readback with an extra member",
      {
        answer: (call, normal) =>
          call.kind === "get" && call.index === 1
            ? {
                ...normal,
                bindings: [
                  {
                    role: grant.props.role,
                    members: [grant.props.member, "user:x@y.z"],
                  },
                ],
              }
            : undefined,
      },
      [grant],
      3,
      1,
    ],
    [
      "a readback after an overlapping revocation",
      {
        answer: (call) =>
          call.kind === "get" && call.index === 1
            ? { version: 1, etag: etagOf("revoked-again") }
            : undefined,
      },
      [grant],
      3,
      1,
    ],
    [
      "a readback at another etag",
      {
        answer: (call, normal) =>
          call.kind === "get" && call.index === 1
            ? { ...normal, etag: etagOf("moved") }
            : undefined,
      },
      [grant],
      3,
      1,
    ],
    [
      "a conditional readback",
      {
        answer: (call, normal) =>
          call.kind === "get" && call.index === 1
            ? {
                ...normal,
                bindings: [
                  {
                    role: grant.props.role,
                    members: [grant.props.member],
                    condition: { expression: "true" },
                  },
                ],
              }
            : undefined,
      },
      [grant],
      3,
      1,
    ],
    [
      "a conflicting write, without a retry",
      {
        answer: (call) =>
          call.kind === "set" ? { status: 409, text: "{}" } : undefined,
      },
      [grant],
      2,
      1,
    ],
    [
      "a failed read, without a retry",
      {
        answer: (call) =>
          call.kind === "get" ? { status: 503, text: "{}" } : undefined,
      },
      [grant],
      1,
      0,
    ],
    [
      "a malformed read",
      {
        answer: (call) =>
          call.kind === "get" ? { status: 200, text: "{" } : undefined,
      },
      [grant],
      1,
      0,
    ],
    ["a denied permission", { allowed: async () => false }, [grant], 1, 1],
    [
      "a permission that is merely truthy",
      { allowed: async () => JSON.parse('"yes"') },
      [grant],
      1,
      1,
    ],
    [
      "a failing permission",
      { allowed: async () => Promise.reject(new Error("no")) },
      [grant],
      1,
      1,
    ],
    ["the other step's grant", {}, [other], 0, 0],
    ["a worker invoker grant", {}, [contract.others.tasksInvoker], 0, 0],
    ["a queue grant", {}, [contract.others.queueEnqueuer], 0, 0],
    ["a sibling PR's grant", {}, [sibling.grants[step]], 0, 0],
  ];

  test.each(refusals)(
    "refuses %s and stops",
    async (_, options, order, sent, permissions) => {
      const { google, asked, provider, reconcile } = setup(step, options);
      expect(await reconcile(order)).toBe(false);
      expect(google.log).toHaveLength(sent);
      expect(asked).toHaveLength(permissions);
      expect(provider.confirmed()).toBeUndefined();
      expect(provider.planned()).toBe(false);
      // Closed: nothing more reaches Google, not even the valid grant.
      expect(await reconcile([grant])).toBe(false);
      expect(google.log).toHaveLength(sent);
      expect(asked).toHaveLength(permissions);
    }
  );

  test("refuses another member on its own resource after reading it", async () => {
    const wrong: Grant =
      step === "api-access"
        ? contract.others.workerOnApi
        : contractOf(prNumber, "dpl_SyntheticOther").grants[step];
    const { google, asked, provider, reconcile } = setup(step);
    expect(await reconcile([wrong])).toBe(false);
    // Only the read: the write never reaches Google or the permission.
    expect(google.log).toEqual([readOf(resource)]);
    expect(asked).toEqual([]);
    expect(provider.confirmed()).toBeUndefined();
  });

  test("refuses a second write, and confirms nothing after it", async () => {
    const { google, asked, provider, reconcile, send } = setup(step);
    expect(await reconcile([grant])).toBe(true);
    const etag = String(google.policy(resource)?.etag);
    await expect(
      send(contract.set(resource), {
        method: "POST",
        body: JSON.stringify({
          policy: {
            version: 1,
            etag,
            bindings: [
              { role: grant.props.role, members: [grant.props.member] },
            ],
          },
        }),
      })
    ).rejects.toBeDefined();
    expect(google.log).toHaveLength(3);
    expect(asked).toHaveLength(1);
    expect(provider.confirmed()).toBeUndefined();
  });

  test("refuses overlapping requests and closes", async () => {
    const { google, provider, send } = setup(step);
    const url = contract.get(resource);
    const results = await Promise.allSettled([
      send(url, readInit(resource)),
      send(url, readInit(resource)),
    ]);
    expect(results.some((r) => r.status === "rejected")).toBe(true);
    expect(google.log.length).toBeLessThanOrEqual(1);
    await expect(send(url, readInit(resource))).rejects.toBeDefined();
    expect(google.log.length).toBeLessThanOrEqual(1);
    expect(provider.planned()).toBe(false);
  });

  test("refuses anything but its policy requests before sending", async () => {
    const { google, send } = setup(step);
    const resourceUrl = contract.get(resource).split(":getIamPolicy")[0] ?? "";
    await expect(send(resourceUrl)).rejects.toBeDefined();
    expect(google.log).toHaveLength(0);
    const fresh = setup(step);
    // A regional Cloud Run host or another query is not the provider's read.
    await expect(
      fresh.send(contract.get(resource).replace(versionQuery, ""), {
        method: readOf(resource).method,
      })
    ).rejects.toBeDefined();
    expect(fresh.google.log).toHaveLength(0);
  });

  test("refuses a request without the access token", async () => {
    const { google, provider } = setup(step);
    await expect(
      provider.fetch(contract.get(resource), {
        method: readOf(resource).method,
      })
    ).rejects.toBeDefined();
    expect(google.log).toHaveLength(0);
  });

  test("keeps the sibling PR at the same deployment apart", async () => {
    const google = syntheticGoogle();
    const providers = [prNumber, prNumber + 1].map((pr) =>
      previewReopeningProvider({
        ...inputOf(step, google.request, async () => true),
        prNumber: pr,
      })
    );
    const [own, theirs] = providers;
    if (!own || !theirs) throw new Error("expected providers");
    expect(
      await reconcileGrants(theirs.fetch, [
        [grant.id, grant.props] as const,
      ]).then(Exit.isSuccess)
    ).toBe(false);
    expect(google.log).toHaveLength(0);
    expect(
      await reconcileGrants(own.fetch, [[grant.id, grant.props] as const]).then(
        Exit.isSuccess
      )
    ).toBe(true);
    expect(
      google.log.every((entry) =>
        entry.url.includes(
          resource === "api" ? "/services/" : "/serviceAccounts/"
        )
      )
    ).toBe(true);
    expect(own.confirmed()).toBe(String(google.policy(resource)?.etag));
    expect(google.policy(resource, 1)).toEqual({
      version: 1,
      etag: policyEtag,
    });
  });

  test("copies its input", async () => {
    const google = syntheticGoogle();
    const input = { ...inputOf(step, google.request, async () => true) };
    const provider = previewReopeningProvider(input);
    if (!provider) throw new Error("expected a provider");
    Object.assign(input, {
      policyEtag: etagOf("changed"),
      deploymentId: "dpl_SyntheticOther",
      step: step === "api-access" ? "frontend-access" : "api-access",
      authorize: async () => false,
    });
    expect(
      await reconcileGrants(provider.fetch, [
        [grant.id, grant.props] as const,
      ]).then(Exit.isSuccess)
    ).toBe(true);
    expect(provider.confirmed()).toBe(String(google.policy(resource)?.etag));
  });
});

describe("previewReopeningProvider inputs", () => {
  const valid = (
    request: PreviewReopeningRequest["request"],
    authorize: PreviewReopeningRequest["authorize"]
  ) => inputOf("api-access", request, authorize);
  const cases: Array<[string, (base: PreviewReopeningRequest) => object]> = [
    ["an unknown step", (b) => ({ ...b, step: "worker-access" })],
    ["a prototype key as step", (b) => ({ ...b, step: "constructor" })],
    ["a boxed step", (b) => ({ ...b, step: new String("api-access") })],
    ["a missing step", ({ step: _, ...b }) => b],
    ["an extra key", (b) => ({ ...b, url: "https://run.googleapis.com" })],
    ["a role selector", (b) => ({ ...b, role: runInvoker })],
    ["a member selector", (b) => ({ ...b, member: "user:x@y.z" })],
    [
      "a symbol key",
      (b) => Object.assign({ ...b }, { [Symbol("member")]: "x" }),
    ],
    [
      "an accessor key",
      (b) => {
        const copy = { ...b };
        Object.defineProperty(copy, "policyEtag", {
          enumerable: true,
          // A valid value, but reading it is recorded as a call.
          get: () => {
            void b.authorize("read an accessor");
            return policyEtag;
          },
        });
        return copy;
      },
    ],
    ["a non-plain object", (b) => Object.assign(Object.create({ x: 1 }), b)],
    ["an array", () => []],
    ["a noncanonical etag", (b) => ({ ...b, policyEtag: "AQI" })],
    ["an empty etag", (b) => ({ ...b, policyEtag: "" })],
    ["a numeric etag", (b) => ({ ...b, policyEtag: 7 })],
    ["a plain access token", (b) => ({ ...b, accessToken: token })],
    [
      "a malformed access token",
      (b) => ({ ...b, accessToken: Redacted.make("bad token") }),
    ],
    ["a non-function request", (b) => ({ ...b, request: {} })],
    ["a non-function permission", (b) => ({ ...b, authorize: "yes" })],
    ["a zero PR", (b) => ({ ...b, prNumber: 0 })],
    ["a fractional PR", (b) => ({ ...b, prNumber: 1.5 })],
    ["a string PR", (b) => ({ ...b, prNumber: "1878" })],
    ["an invalid deployment", (b) => ({ ...b, deploymentId: "dpl_" })],
    ["a deployment with a path", (b) => ({ ...b, deploymentId: "dpl_a/b" })],
    ["a non-string deployment", (b) => ({ ...b, deploymentId: 1 })],
  ];

  test.each(cases)(
    "refuses to start with %s, before any request",
    (_, make) => {
      const calls: string[] = [];
      const input = make(
        valid(
          async (url) => {
            calls.push(url);
            return Response.json({});
          },
          async (id) => {
            calls.push(id);
            return true;
          }
        )
      );
      // The input is deliberately not a request.
      expect(
        Reflect.apply(previewReopeningProvider, undefined, [input])
      ).toBeUndefined();
      expect(calls).toEqual([]);
    }
  );

  test("refuses no object at all", () => {
    expect(
      Reflect.apply(previewReopeningProvider, undefined, [null])
    ).toBeUndefined();
  });

  test("accepts a null-prototype object with exactly its keys", () => {
    const input = Object.assign(
      Object.create(null),
      valid(
        async () => Response.json({}),
        async () => true
      )
    );
    expect(previewReopeningProvider(input)).toBeDefined();
  });
});
