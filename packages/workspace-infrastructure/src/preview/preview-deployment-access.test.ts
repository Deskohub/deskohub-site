import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import { runOnRealClock } from "../real-clock.test-utils";
import {
  type PreviewDeploymentAccessRequest,
  previewDeploymentAccessProvider,
} from "./preview-deployment-access";
import {
  accessor,
  type Call,
  contract,
  database,
  deploymentId,
  type Grant,
  initialPolicy,
  inputOf,
  otherDeployment,
  otherDeploymentId,
  policyEtag,
  prNumber,
  reconcile,
  setup,
  sibling,
  syntheticGoogle,
  token,
  versionQuery,
} from "./preview-deployment-access.test-utils";
import {
  etagOf,
  type PolicyBody,
} from "./preview-foundation-policy.test-utils";

runOnRealClock();

const { api, worker, frontend } = contract.grants;
const read = { method: "GET", url: contract.get, body: "" };
const readers = [contract.members.api, contract.members.worker];

// Nothing may log, least of all a token or a provider answer.
const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
let spies: Array<ReturnType<typeof spyOn>> = [];
beforeEach(() => {
  spies = consoleMethods.map((method) =>
    spyOn(console, method).mockImplementation(() => undefined)
  );
});
afterEach(() => {
  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

/** Refusal cases shared by both phases: options, grants, sent, permissions. */
type Refusal = [
  string,
  Parameters<typeof setup>[1],
  ReadonlyArray<Grant>,
  number,
  number,
];

const runRefusal = async (
  phase: "services" | "frontend",
  options: Parameters<typeof setup>[1],
  grants: ReadonlyArray<Grant>,
  sent: number,
  permissions: number,
  valid: ReadonlyArray<Grant>
) => {
  const { google, asked, provider, reconcile: apply } = setup(phase, options);
  expect(await apply(grants)).toBe(false);
  expect(google.log).toHaveLength(sent);
  expect(asked).toHaveLength(permissions);
  expect(provider.confirmed()).toBeUndefined();
  expect(provider.planned()).toBe(false);
  // Closed: nothing more reaches Google, not even the valid grants.
  expect(await apply(valid)).toBe(false);
  expect(google.log).toHaveLength(sent);
  expect(asked).toHaveLength(permissions);
  expect(provider.confirmed()).toBeUndefined();
  // Never another deployment's, the sibling PR's or the database secret.
  expect(
    google.log.every((e) => e.url.startsWith(contract.get.split(":")[0] ?? "-"))
  ).toBe(true);
};

/** Answers shared by both phases, with their sent and permission counts. */
const sharedRefusals = (valid: ReadonlyArray<Grant>): Refusal[] => [
  [
    "a write answered at the read etag",
    {
      answer: (call, normal) =>
        call.kind === "set" ? { ...normal, etag: policyEtag } : undefined,
    },
    valid,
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
              bindings: [{ role: accessor, members: ["user:x@y.z"] }],
            }
          : undefined,
    },
    valid,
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
                  role: accessor,
                  members: [
                    ...(normal.bindings?.[0]?.members ?? []),
                    "user:x@y.z",
                  ],
                },
              ],
            }
          : undefined,
    },
    valid,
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
    valid,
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
              version: 3,
              bindings: (normal.bindings ?? []).map((b) => ({
                ...b,
                condition: { expression: "true" },
              })),
            }
          : undefined,
    },
    valid,
    3,
    1,
  ],
  [
    "a conflicting write, without a retry",
    {
      answer: (call) =>
        call.kind === "set" ? { status: 409, text: "{}" } : undefined,
    },
    valid,
    2,
    1,
  ],
  [
    "an ambiguous server error on the write, without a retry",
    {
      answer: (call) =>
        call.kind === "set" ? { status: 503, text: "{}" } : undefined,
    },
    valid,
    2,
    1,
  ],
  [
    "a lost reply to the write, without a retry",
    {
      answer: (call) => {
        if (call.kind === "set") throw new Error("connection reset");
        return undefined;
      },
    },
    valid,
    2,
    1,
  ],
  [
    "a failed read, without a retry",
    {
      answer: (call) =>
        call.kind === "get" ? { status: 503, text: "{}" } : undefined,
    },
    valid,
    1,
    0,
  ],
  [
    "a malformed read",
    {
      answer: (call) =>
        call.kind === "get" ? { status: 200, text: "{" } : undefined,
    },
    valid,
    1,
    0,
  ],
  [
    "a policy at another etag",
    {
      answer: (call: Call, normal: PolicyBody) =>
        call.kind === "get" && call.index === 0
          ? { ...normal, etag: etagOf("drift") }
          : undefined,
    },
    valid,
    1,
    0,
  ],
  [
    "a version 3 policy",
    {
      answer: (call: Call, normal: PolicyBody) =>
        call.kind === "get" && call.index === 0
          ? { ...normal, version: 3 }
          : undefined,
    },
    valid,
    1,
    0,
  ],
  ["a denied permission", { allowed: async () => false }, valid, 1, 1],
  [
    "a permission that is merely truthy",
    { allowed: async () => JSON.parse('"yes"') },
    valid,
    1,
    1,
  ],
  [
    "a failing permission",
    { allowed: async () => Promise.reject(new Error("no")) },
    valid,
    1,
    1,
  ],
  ["another deployment's grant", {}, [otherDeployment.grants.api], 0, 0],
  ["the sibling PR's grant", {}, [sibling.grants.api], 0, 0],
  [
    "a grant on the database secret",
    {},
    [
      {
        id: api.id,
        props: { ...api.props, name: database.name },
      },
    ],
    0,
    0,
  ],
  [
    "the secret by project ID",
    {},
    [
      {
        id: api.id,
        props: {
          ...api.props,
          name: contract.name.replace(
            /^projects\/[0-9]+\//,
            `projects/${contract.resources.project}/`
          ),
        },
      },
    ],
    0,
    0,
  ],
  [
    "a regional secret name",
    {},
    [
      {
        id: api.id,
        props: {
          ...api.props,
          name: contract.name.replace(
            "/secrets/",
            `/locations/${contract.resources.region}/secrets/`
          ),
        },
      },
    ],
    0,
    0,
  ],
];

describe("previewDeploymentAccessProvider services", () => {
  test("adds only the API and worker readers to the empty policy", async () => {
    const { google, asked, provider, reconcile: apply } = setup("services");
    expect(provider.planned()).toBe(false);
    expect(await apply([api, worker])).toBe(true);

    // Each reader: read, one conditional write, read back.
    expect(google.log).toHaveLength(6);
    const [first, write1, back1, second, write2, back2] = google.log;
    for (const entry of [first, back1, second, back2])
      expect(entry).toEqual(read);
    expect(write1?.url).toBe(contract.set);
    expect(JSON.parse(write1?.body ?? "")).toEqual({
      policy: {
        version: 1,
        etag: policyEtag,
        bindings: [{ role: accessor, members: [contract.members.api] }],
      },
    });
    const afterApi = JSON.parse(write2?.body ?? "").policy;
    expect(afterApi.etag).not.toBe(policyEtag);
    expect(afterApi.bindings).toEqual([{ role: accessor, members: readers }]);

    expect(asked).toEqual([api.id, worker.id]);
    const final = google.policy();
    expect(final?.bindings).toEqual([{ role: accessor, members: readers }]);
    expect(provider.confirmed()).toBe(String(final?.etag));
    expect(provider.planned()).toBe(false);
    for (const target of ["other", "sibling", "database"] as const) {
      expect(google.policy(target)).toEqual(
        target === "sibling"
          ? initialPolicy("services", sibling)
          : initialPolicy("services")
      );
    }
  });

  test("accepts the readers in either order", async () => {
    const { google, asked, provider, reconcile: apply } = setup("services");
    expect(await apply([worker, api])).toBe(true);
    expect(asked).toEqual([worker.id, api.id]);
    expect(provider.confirmed()).toBe(String(google.policy()?.etag));
  });

  test("is planned only after reading the empty policy, and confirms only both", async () => {
    const { provider, reconcile: apply, send } = setup("services");
    expect((await send(contract.get)).status).toBe(200);
    expect(provider.planned()).toBe(true);
    expect(await apply([api])).toBe(true);
    expect(provider.planned()).toBe(false);
    expect(provider.confirmed()).toBeUndefined();
    expect(await apply([worker])).toBe(true);
    expect(provider.confirmed()).toBeDefined();
  });

  const refusals: Refusal[] = [
    ...sharedRefusals([api, worker]),
    [
      "a policy that already holds a reader",
      {
        initial: {
          version: 1,
          etag: policyEtag,
          bindings: [{ role: accessor, members: [contract.members.api] }],
        },
      },
      [api, worker],
      1,
      0,
    ],
    [
      "a policy with an unrelated grant",
      {
        initial: {
          version: 1,
          etag: policyEtag,
          bindings: [{ role: "roles/viewer", members: ["user:x@y.z"] }],
        },
      },
      [api, worker],
      1,
      0,
    ],
    ["the frontend grant", {}, [frontend], 1, 0],
    [
      "another member on its own secret",
      {},
      [{ id: api.id, props: { ...api.props, member: "user:x@y.z" } }],
      1,
      0,
    ],
    [
      "another role on its own secret",
      {},
      [
        {
          id: api.id,
          props: { ...api.props, role: "roles/secretmanager.admin" },
        },
      ],
      1,
      0,
    ],
  ];

  test.each(refusals)(
    "refuses %s and stops",
    (_, options, grants, sent, permissions) =>
      runRefusal("services", options, grants, sent, permissions, [api, worker])
  );

  test("refuses a reader's second write, and confirms nothing after it", async () => {
    const {
      google,
      asked,
      provider,
      reconcile: apply,
      send,
    } = setup("services");
    expect(await apply([api])).toBe(true);
    const current = google.policy();
    await expect(
      send(contract.set, {
        method: "POST",
        body: JSON.stringify({
          policy: {
            ...current,
            bindings: [{ role: accessor, members: readers }],
          },
        }),
      })
    ).resolves.toBeDefined();
    // Under the one-use gate the worker write was its first; now repeat it.
    const latest = google.policy();
    await expect(
      send(contract.set, {
        method: "POST",
        body: JSON.stringify({ policy: latest }),
      })
    ).rejects.toBeDefined();
    expect(asked).toEqual([api.id, worker.id]);
    expect(provider.confirmed()).toBeUndefined();
  });
});

describe("previewDeploymentAccessProvider frontend", () => {
  test("adds only the deployment's principal beside both readers", async () => {
    const { google, asked, provider, reconcile: apply } = setup("frontend");
    expect(await apply([frontend])).toBe(true);
    const [first, write, back] = google.log;
    expect(google.log).toHaveLength(3);
    expect(first).toEqual(read);
    expect(back).toEqual(read);
    expect(write?.url).toBe(contract.set);
    expect(JSON.parse(write?.body ?? "")).toEqual({
      policy: {
        version: 1,
        etag: policyEtag,
        bindings: [
          { role: accessor, members: [...readers, contract.members.frontend] },
        ],
      },
    });
    expect(asked).toEqual([frontend.id]);
    const final = google.policy();
    expect(final?.bindings).toEqual([
      { role: accessor, members: [...readers, contract.members.frontend] },
    ]);
    expect(provider.confirmed()).toBe(String(final?.etag));
    expect(google.policy("other")).toEqual(initialPolicy("frontend"));
  });

  test("is planned only after reading both readers at the pinned etag", async () => {
    const { provider, reconcile: apply, send } = setup("frontend");
    expect(provider.planned()).toBe(false);
    expect((await send(contract.get)).status).toBe(200);
    expect(provider.planned()).toBe(true);
    expect(await apply([frontend])).toBe(true);
    expect(provider.planned()).toBe(false);
  });

  test("writes nothing for a reader that is already present", async () => {
    const { google, asked, provider, reconcile: apply } = setup("frontend");
    expect(await apply([api])).toBe(true);
    expect(google.log.every((e) => e.method === "GET")).toBe(true);
    expect(asked).toEqual([]);
    expect(provider.confirmed()).toBeUndefined();
    expect(await apply([frontend])).toBe(true);
    expect(provider.confirmed()).toBe(String(google.policy()?.etag));
  });

  const readersOnly = (members: ReadonlyArray<string>): PolicyBody => ({
    version: 1,
    etag: policyEtag,
    bindings: [{ role: accessor, members }],
  });
  const refusals: Refusal[] = [
    ...sharedRefusals([frontend]),
    [
      "an empty policy",
      { initial: { version: 1, etag: policyEtag } },
      [frontend],
      1,
      0,
    ],
    [
      "only the API reader",
      { initial: readersOnly([contract.members.api]) },
      [frontend],
      1,
      0,
    ],
    [
      "an extra reader",
      { initial: readersOnly([...readers, "user:x@y.z"]) },
      [frontend],
      1,
      0,
    ],
    [
      "the principal already present",
      { initial: readersOnly([...readers, contract.members.frontend]) },
      [frontend],
      1,
      0,
    ],
    [
      "both readers at another etag",
      { initial: { ...readersOnly(readers), etag: etagOf("other") } },
      [frontend],
      1,
      0,
    ],
    [
      "conditional readers",
      {
        initial: {
          version: 3,
          etag: policyEtag,
          bindings: [
            {
              role: accessor,
              members: readers,
              condition: { expression: "true" },
            },
          ],
        },
      },
      [frontend],
      1,
      0,
    ],
    [
      "another deployment's principal on its own secret",
      {},
      [
        {
          id: frontend.id,
          props: {
            ...frontend.props,
            member: otherDeployment.members.frontend,
          },
        },
      ],
      1,
      0,
    ],
    [
      "the pool's whole set of deployments",
      {},
      [
        {
          id: frontend.id,
          props: {
            ...frontend.props,
            member: contract.members.frontend.replace(
              /^principal:\/\/(.*)\/subject\/.*$/,
              "principalSet://$1/*"
            ),
          },
        },
      ],
      1,
      0,
    ],
    [
      "another deployment's frontend grant",
      {},
      [otherDeployment.grants.frontend],
      0,
      0,
    ],
  ];

  test.each(refusals)(
    "refuses %s and stops",
    (_, options, grants, sent, permissions) =>
      runRefusal("frontend", options, grants, sent, permissions, [frontend])
  );

  test("refuses removing a reader with the principal's write", async () => {
    const { google, asked, provider, send } = setup("frontend");
    expect((await send(contract.get)).status).toBe(200);
    await expect(
      send(contract.set, {
        method: "POST",
        body: JSON.stringify({
          policy: {
            version: 1,
            etag: policyEtag,
            bindings: [
              {
                role: accessor,
                members: [contract.members.api, contract.members.frontend],
              },
            ],
          },
        }),
      })
    ).rejects.toBeDefined();
    expect(google.log).toHaveLength(1);
    expect(asked).toEqual([]);
    expect(provider.confirmed()).toBeUndefined();
  });
});

describe.each(["services", "frontend"] as const)(
  "previewDeploymentAccessProvider %s transport",
  (phase) => {
    test("refuses overlapping requests and closes", async () => {
      const { google, provider, send } = setup(phase);
      const results = await Promise.allSettled([
        send(contract.get),
        send(contract.get),
      ]);
      expect(results.some((r) => r.status === "rejected")).toBe(true);
      expect(google.log.length).toBeLessThanOrEqual(1);
      await expect(send(contract.get)).rejects.toBeDefined();
      expect(google.log.length).toBeLessThanOrEqual(1);
      expect(provider.planned()).toBe(false);
    });

    test("refuses a conditional write after reading", async () => {
      const { google, asked, provider, send } = setup(phase);
      expect((await send(contract.get)).status).toBe(200);
      const grant = phase === "services" ? api : frontend;
      const held = phase === "services" ? [] : readers;
      await expect(
        send(contract.set, {
          method: "POST",
          body: JSON.stringify({
            policy: {
              version: 3,
              etag: policyEtag,
              bindings: [
                ...(held.length ? [{ role: accessor, members: held }] : []),
                {
                  role: accessor,
                  members: [grant.props.member],
                  condition: { expression: "true" },
                },
              ],
            },
          }),
        })
      ).rejects.toBeDefined();
      expect(google.log).toHaveLength(1);
      expect(asked).toEqual([]);
      expect(provider.confirmed()).toBeUndefined();
    });

    test("refuses anything but its policy requests before sending", async () => {
      const urls = [
        contract.get.split(":getIamPolicy")[0] ?? "",
        `${contract.get.split(":getIamPolicy")[0]}/versions/1:access`,
        contract.get.replace(versionQuery, ""),
        `${contract.get}&x=1`,
        otherDeployment.get,
        sibling.get,
        database.get,
        `https://evil.example/v1/${contract.name}:getIamPolicy${versionQuery}`,
      ];
      for (const url of urls) {
        const { google, send } = setup(phase);
        await expect(send(url)).rejects.toBeDefined();
        expect(google.log).toHaveLength(0);
      }
    });

    test("refuses a request without the access token, without echoing it", async () => {
      const { google, provider } = setup(phase);
      const failure = await provider
        .fetch(contract.get, { headers: { authorization: "Bearer wrong" } })
        .then(
          () => undefined,
          (error: Error) => error
        );
      expect(failure).toBeDefined();
      expect(String(failure)).not.toContain(token);
      expect(JSON.stringify(failure)).not.toContain(token);
      expect(google.log).toHaveLength(0);
    });

    test("keeps the sibling PR at the same deployment apart", async () => {
      const google = syntheticGoogle(phase);
      const theirs = previewDeploymentAccessProvider({
        ...inputOf(phase, google.request, async () => true),
        prNumber: prNumber + 1,
      });
      if (!theirs) throw new Error("expected a provider");
      const grants = phase === "services" ? [api, worker] : [frontend];
      expect(await reconcile(theirs.fetch, grants)).toBe(false);
      expect(google.log).toHaveLength(0);
    });

    test("keeps another deployment of the PR apart", async () => {
      const google = syntheticGoogle(phase);
      const theirs = previewDeploymentAccessProvider({
        ...inputOf(phase, google.request, async () => true),
        deploymentId: otherDeploymentId,
      });
      if (!theirs) throw new Error("expected a provider");
      const grants = phase === "services" ? [api, worker] : [frontend];
      expect(await reconcile(theirs.fetch, grants)).toBe(false);
      expect(google.log).toHaveLength(0);
    });

    test("copies its input", async () => {
      const google = syntheticGoogle(phase);
      const input = { ...inputOf(phase, google.request, async () => true) };
      const provider = previewDeploymentAccessProvider(input);
      if (!provider) throw new Error("expected a provider");
      Object.assign(input, {
        policyEtag: etagOf("changed"),
        deploymentId: otherDeploymentId,
        phase: phase === "services" ? "frontend" : "services",
        authorize: async () => false,
      });
      const grants = phase === "services" ? [api, worker] : [frontend];
      expect(await reconcile(provider.fetch, grants)).toBe(true);
      expect(provider.confirmed()).toBe(String(google.policy()?.etag));
    });
  }
);

describe("previewDeploymentAccessProvider inputs", () => {
  const valid = (
    request: PreviewDeploymentAccessRequest["request"],
    authorize: PreviewDeploymentAccessRequest["authorize"]
  ) => inputOf("services", request, authorize);
  const cases: Array<
    [string, (base: PreviewDeploymentAccessRequest) => object]
  > = [
    ["an unknown phase", (b) => ({ ...b, phase: "empty" })],
    ["a prototype key as phase", (b) => ({ ...b, phase: "constructor" })],
    ["a boxed phase", (b) => ({ ...b, phase: new String("services") })],
    ["a missing phase", ({ phase: _, ...b }) => b],
    ["a missing etag", ({ policyEtag: _, ...b }) => b],
    ["a secret selector", (b) => ({ ...b, secret: database.name })],
    ["a project selector", (b) => ({ ...b, project: "other-project" })],
    ["a role selector", (b) => ({ ...b, role: accessor })],
    ["a member selector", (b) => ({ ...b, member: "user:x@y.z" })],
    ["an accounts selector", (b) => ({ ...b, accounts: ["user:x@y.z"] })],
    ["a targets selector", (b) => ({ ...b, targets: [contract.name] })],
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
            void b.authorize("read an accessor", {
              etag: policyEtag,
              grants: [],
            });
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
        Reflect.apply(previewDeploymentAccessProvider, undefined, [input])
      ).toBeUndefined();
      expect(calls).toEqual([]);
    }
  );

  test("refuses no object at all", () => {
    expect(
      Reflect.apply(previewDeploymentAccessProvider, undefined, [null])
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
    expect(previewDeploymentAccessProvider(input)).toBeDefined();
  });

  test("names the deployment's own secret by project number", () => {
    expect(contract.name).toMatch(/^projects\/[0-9]+\/secrets\/wp-/);
    expect(contract.name).not.toBe(otherDeployment.name);
    expect(contract.name).not.toBe(sibling.name);
    expect(deploymentId).not.toBe(otherDeploymentId);
  });
});
