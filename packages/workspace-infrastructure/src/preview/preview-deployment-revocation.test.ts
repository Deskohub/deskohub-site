import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { previewRecordPlan } from "@deskohub/workspace-cloud-run/preview-environment";
import * as Redacted from "effect/Redacted";
import { runOnRealClock } from "../real-clock.test-utils";
import type { PreviewDeploymentAccess } from "./preview-deployment-revocation";
import {
  type Answer,
  accessor,
  after,
  before,
  deploymentId,
  json,
  membersOf,
  next,
  original,
  otherDeployment,
  policy,
  principalOf,
  prNumber,
  run,
  runtimeMember,
  secretOf,
  services,
  sibling,
  success,
  text,
  token,
} from "./preview-deployment-revocation.test-utils";
import {
  revokePreviewDelivery,
  revokePreviewDeploymentAccess,
} from "./preview-iam-revocation";

runOnRealClock();

const removals = ["frontend", "services"] as const;
const readHeaders = [
  ["accept", "application/json"],
  ["authorization", `Bearer ${token}`],
];
const writeHeaders = [...readHeaders, ["content-type", "application/json"]];
const urls = secretOf();

describe("remove one deployment's access to its runtime secret", () => {
  test.each([
    ["frontend", [{ role: accessor, members: services() }]],
    ["services", []],
  ] as const)(
    "remove %s access in one write under the verified etag",
    async (remove, kept) => {
      const { result, calls, log } = await run(remove, success(remove));
      expect(result).toBe(next);
      expect(log).toEqual(["get", "authorize", "set", "get"]);
      const read = {
        url: urls.getUrl,
        method: "GET",
        headers: readHeaders,
        body: undefined,
        redirect: "error",
      };
      expect(calls).toEqual([
        read,
        {
          url: urls.setUrl,
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({
            policy: { etag: original, bindings: kept, version: 1 },
          }),
          redirect: "error",
        },
        read,
      ]);
    }
  );

  test("name the secret and principal the record plan declares", () => {
    const plan = previewRecordPlan(prNumber, [
      { deploymentId, phase: "frontend" },
    ]);
    const identity = plan.records[0]?.identity;
    expect(identity?.secretId).toBe(urls.secretId);
    expect(identity?.principal).toBe(principalOf());
    expect(plan.records[0]?.readers).toEqual(["api", "worker", "frontend"]);
    expect(`serviceAccount:${plan.resources.service_accounts.api}`).toBe(
      runtimeMember("api")
    );
  });

  test.each(removals)(
    "accept %s's members in any order and an absent version",
    async (remove) => {
      const { before: members, after: kept } = membersOf(remove);
      const { result, calls } = await run(remove, [
        json(200, {
          etag: original,
          bindings: [{ role: accessor, members: [...members].reverse() }],
        }),
        json(200, {
          etag: next,
          bindings:
            kept.length === 0
              ? undefined
              : [{ role: accessor, members: [...kept].reverse() }],
        }),
        json(200, {
          etag: next,
          bindings:
            kept.length === 0 ? [] : [{ role: accessor, members: kept }],
        }),
      ]);
      expect(result).toBe(next);
      expect(calls[1]?.body).toBe(
        JSON.stringify({
          policy: {
            etag: original,
            bindings:
              kept.length === 0 ? [] : [{ role: accessor, members: kept }],
          },
        })
      );
    }
  );
});

describe("refuse input before any traffic", () => {
  test.each([
    ["a zero PR", { prNumber: 0 }],
    ["a negative PR", { prNumber: -1878 }],
    ["a fractional PR", { prNumber: 1878.5 }],
    ["a string PR", { prNumber: "1878" }],
    ["a NaN PR", { prNumber: Number.NaN }],
    ["an unsafe PR", { prNumber: 2 ** 53 }],
    ["an overlong PR", { prNumber: 1_000_000_000 }],
    ["a missing deployment", { deploymentId: undefined }],
    ["a bare deployment prefix", { deploymentId: "dpl_" }],
    ["a deployment path", { deploymentId: "dpl_a/../b" }],
    ["a deployment with a space", { deploymentId: "dpl_a b" }],
    ["a deployment URL", { deploymentId: principalOf() }],
    [
      "a deployment object",
      { deploymentId: { toString: (): string => deploymentId } },
    ],
    ["an empty removal", { remove: "empty" }],
    ["an api removal", { remove: "api" }],
    ["a worker removal", { remove: "worker" }],
    ["an inherited removal", { remove: "toString" }],
    ["a prototype removal", { remove: "__proto__" }],
    ["a missing removal", { remove: undefined }],
    ["a removal object", { remove: { toString: (): string => "services" } }],
    ["a missing etag", { policyEtag: undefined }],
    ["an empty etag", { policyEtag: "" }],
    ["an unpadded etag", { policyEtag: "AQ" }],
    ["a non-canonical etag", { policyEtag: "AB==" }],
    ["a plain token", { accessToken: token }],
    ["a malformed token", { accessToken: Redacted.make("bad token") }],
    ["no request", { request: undefined }],
    ["no authorize", { authorize: true }],
  ])("refuse %s", async (_, overrides) => {
    for (const remove of removals) {
      const { result, calls, asked } = await run(
        remove,
        success(remove),
        overrides
      );
      expect(result).toBeUndefined();
      expect(calls).toEqual([]);
      expect(asked()).toBe(0);
    }
  });

  test("refuse any caller-supplied target before the first read", async () => {
    for (const override of [
      { target: "database" },
      { resource: "https://example.com/" },
      { getUrl: "https://example.com/get" },
      { setUrl: "https://example.com/set" },
      { bindings: new Map() },
      { [Symbol("reader")]: "extra" },
    ]) {
      const { result, calls, asked } = await run(
        "services",
        success("services"),
        override
      );
      expect(result).toBeUndefined();
      expect(calls).toEqual([]);
      expect(asked()).toBe(0);
    }
  });

  test("never throw for hostile input", async () => {
    let sent = 0;
    const valid = {
      prNumber,
      deploymentId,
      remove: "frontend" as const,
      policyEtag: original,
      accessToken: Redacted.make(token),
      request: async () => {
        sent += 1;
        return json(200, before("frontend"));
      },
      authorize: async () => true,
    };
    const hostile = new Proxy(valid, {
      get: () => {
        throw new Error("hostile");
      },
    });
    let getters = 0;
    const accessor = {
      ...valid,
      get deploymentId() {
        getters++;
        return deploymentId;
      },
    };
    expect(await revokePreviewDeploymentAccess(accessor)).toBeUndefined();
    expect(getters).toBe(0);
    expect(
      await revokePreviewDeploymentAccess(Object.create(valid))
    ).toBeUndefined();
    expect(
      await revokePreviewDeploymentAccess(
        Object.defineProperty({ ...valid }, "peer", { value: "extra" })
      )
    ).toBeUndefined();
    expect(await revokePreviewDeploymentAccess(hostile)).toBeUndefined();
    expect(sent).toBe(0);
  });
});

describe("refuse a policy that is not exactly the phase's grants", () => {
  const api = runtimeMember("api");
  const worker = runtimeMember("worker");
  const principal = principalOf();
  const bound = (...bindings: ReadonlyArray<unknown>) =>
    json(200, { version: 1, etag: original, bindings });
  const b = (role: string, members: ReadonlyArray<string>) => ({
    role,
    members,
  });

  const cases: ReadonlyArray<
    readonly [string, PreviewDeploymentAccess, Answer]
  > = [
    ["a missing policy", "frontend", json(404, { error: { code: 404 } })],
    ["a denied read", "services", json(403, { error: { code: 403 } })],
    ["a server error", "frontend", text(500, "")],
    ["a redirect", "services", new Response(null, { status: 302 })],
    [
      "a moved etag",
      "frontend",
      json(200, { ...before("frontend"), etag: "BAUG" }),
    ],
    ["an empty policy", "services", bound()],
    ["an empty policy", "frontend", bound()],
    // Phase mismatches.
    [
      "services without the principal",
      "frontend",
      bound(b(accessor, services())),
    ],
    [
      "the principal still granted",
      "services",
      bound(b(accessor, [api, worker, principal])),
    ],
    ["the principal alone", "frontend", bound(b(accessor, [principal]))],
    ["only the api", "services", bound(b(accessor, [api]))],
    ["only the worker", "frontend", bound(b(accessor, [worker, principal]))],
    // Foreign subjects.
    [
      "another deployment's principal",
      "frontend",
      bound(b(accessor, [api, worker, principalOf(otherDeployment)])),
    ],
    [
      "both deployments' principals",
      "frontend",
      bound(
        b(accessor, [api, worker, principal, principalOf(otherDeployment)])
      ),
    ],
    [
      "a sibling PR's api",
      "services",
      bound(b(accessor, [runtimeMember("api", sibling), worker])),
    ],
    [
      "an extra reader",
      "services",
      bound(b(accessor, [api, worker, `user:${testEmailAddress("someone")}`])),
    ],
    [
      "a principal set",
      "frontend",
      bound(
        b(accessor, [
          api,
          worker,
          principal.replace("/subject/", "/attribute.deployment/"),
        ])
      ),
    ],
    // Duplicates and other roles.
    ["a duplicate member", "services", bound(b(accessor, [api, api, worker]))],
    [
      "a duplicate principal",
      "frontend",
      bound(b(accessor, [api, worker, principal, principal])),
    ],
    [
      "a split binding",
      "frontend",
      bound(b(accessor, [api, worker]), b(accessor, [principal])),
    ],
    [
      "another role",
      "services",
      bound(b(accessor, [api, worker]), b("roles/secretmanager.viewer", [api])),
    ],
    [
      "the wrong role",
      "services",
      bound(b("roles/secretmanager.admin", [api, worker])),
    ],
    // Shapes outside an unconditional version 1 policy.
    [
      "a condition",
      "frontend",
      bound({
        ...b(accessor, [api, worker, principal]),
        condition: { expression: "true" },
      }),
    ],
    ["version 3", "services", json(200, { ...before("services"), version: 3 })],
    [
      "audit configs",
      "services",
      json(200, { ...before("services"), auditConfigs: [] }),
    ],
    ["malformed JSON", "frontend", text(200, "{")],
    [
      "a transport failure",
      "services",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ];
  test.each(cases)(
    "refuse %s when removing %s without asking or writing",
    async (_, remove, answer) => {
      const { result, calls, asked } = await run(remove, [answer]);
      expect(result).toBeUndefined();
      expect(asked()).toBe(0);
      expect(calls.map((call) => call.url)).toEqual([urls.getUrl]);
    }
  );

  test("refuse another etag than the caller verified", async () => {
    const { result, calls, asked } = await run(
      "frontend",
      success("frontend"),
      { policyEtag: "BAUG" }
    );
    expect(result).toBeUndefined();
    expect(asked()).toBe(0);
    expect(calls).toHaveLength(1);
  });
});

describe("write only with a literal permission", () => {
  test.each([
    ["false", async () => false],
    ["a truthy string", async () => "true"],
    ["one", async () => 1],
    ["a rejection", () => Promise.reject(new Error("no"))],
    [
      "a synchronous throw",
      () => {
        throw new Error("no");
      },
    ],
  ])("refuse %s", async (_, authorize) => {
    let asked = 0;
    const { result, calls } = await run("frontend", success("frontend"), {
      authorize: () => {
        asked += 1;
        return authorize();
      },
    });
    expect(result).toBeUndefined();
    expect(asked).toBe(1);
    expect(calls.map((call) => call.url)).toEqual([urls.getUrl]);
  });
});

describe("accept only the exact remaining grants at a new etag", () => {
  const api = runtimeMember("api");
  const worker = runtimeMember("worker");
  const cases: ReadonlyArray<
    readonly [string, PreviewDeploymentAccess, Answer]
  > = [
    [
      "a conflict",
      "frontend",
      json(409, { error: { code: 409, status: "ABORTED" } }),
    ],
    ["a failed precondition", "services", json(412, { error: { code: 412 } })],
    ["a server error", "frontend", text(500, "")],
    ["a redirect", "services", new Response(null, { status: 307 })],
    ["the unchanged etag", "frontend", json(200, policy(services(), original))],
    [
      "a non-canonical etag",
      "services",
      json(200, { version: 1, etag: "bmV4dA" }),
    ],
    ["an emptied policy", "frontend", json(200, policy([], next))],
    [
      "the principal kept",
      "frontend",
      json(200, policy(membersOf("frontend").before, next)),
    ],
    ["only the api kept", "frontend", json(200, policy([api], next))],
    ["a remaining reader", "services", json(200, policy([worker], next))],
    ["both readers remaining", "services", json(200, policy(services(), next))],
    [
      "a duplicate member",
      "frontend",
      json(200, policy([api, worker, worker], next)),
    ],
    [
      "a condition",
      "frontend",
      json(200, {
        version: 1,
        etag: next,
        bindings: [
          {
            role: accessor,
            members: services(),
            condition: { expression: "true" },
          },
        ],
      }),
    ],
    ["version 3", "services", json(200, { version: 3, etag: next })],
    [
      "an unknown key",
      "services",
      json(200, { ...after("services"), kind: 1 }),
    ],
    ["malformed JSON", "frontend", text(200, "")],
    [
      "a lost answer",
      "frontend",
      () => {
        throw new TypeError("socket hang up");
      },
    ],
  ];
  test.each(cases)(
    "refuse %s when removing %s without retry or readback",
    async (_, remove, answer) => {
      const { result, calls, asked } = await run(remove, [
        json(200, before(remove)),
        answer,
        json(200, after(remove)),
      ]);
      expect(result).toBeUndefined();
      expect(asked()).toBe(1);
      expect(calls.map((call) => call.url)).toEqual([urls.getUrl, urls.setUrl]);
    }
  );
});

describe("require a matching independent readback", () => {
  const cases: ReadonlyArray<
    readonly [string, PreviewDeploymentAccess, Answer]
  > = [
    ["another etag", "frontend", json(200, policy(services(), "BAUG"))],
    ["the original policy", "frontend", json(200, before("frontend"))],
    [
      "a restored principal",
      "frontend",
      json(200, policy(membersOf("frontend").before, next)),
    ],
    ["an emptied policy", "frontend", json(200, policy([], next))],
    [
      "a restored reader",
      "services",
      json(200, policy([runtimeMember("api")], next)),
    ],
    [
      "a missing version",
      "frontend",
      json(200, { etag: next, bindings: after("frontend").bindings }),
    ],
    ["a missing policy", "services", json(404, { error: { code: 404 } })],
    ["malformed JSON", "services", text(200, "{")],
    [
      "a transport failure",
      "frontend",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ];
  test.each(cases)(
    "refuse %s when removing %s without another write",
    async (_, remove, answer) => {
      const { result, calls, asked } = await run(remove, [
        json(200, before(remove)),
        json(200, after(remove)),
        answer,
      ]);
      expect(result).toBeUndefined();
      expect(asked()).toBe(1);
      expect(calls.map((call) => call.url)).toEqual([
        urls.getUrl,
        urls.setUrl,
        urls.getUrl,
      ]);
    }
  );
});

describe("isolate deployments", () => {
  test("touch only this deployment's secret in this PR", async () => {
    const other = secretOf(otherDeployment);
    const sib = secretOf(deploymentId, sibling);
    expect(new Set([urls.secretId, other.secretId, sib.secretId]).size).toBe(3);
    for (const remove of removals) {
      const { calls } = await run(remove, success(remove));
      for (const call of calls) {
        expect([urls.getUrl, urls.setUrl]).toContain(call.url);
      }
    }
  });

  test("refuse a second invocation on a secret in flight", async () => {
    let release: (allowed: boolean) => void = () => undefined;
    const first = run("frontend", success("frontend"), {
      authorize: () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    });
    await Bun.sleep(10);
    const second = await run("services", success("services"));
    expect(second.result).toBeUndefined();
    expect(second.calls).toEqual([]);

    const otherSecret = await run(
      "frontend",
      [
        json(200, policy([...services(), principalOf(otherDeployment)])),
        json(200, after("frontend")),
        json(200, after("frontend")),
      ],
      { deploymentId: otherDeployment }
    );
    expect(otherSecret.result).toBe(next);
    expect(otherSecret.calls[0]?.url).toBe(secretOf(otherDeployment).getUrl);

    release(true);
    expect((await first).result).toBe(next);
    expect((await run("services", success("services"))).result).toBe(next);
  });
});

describe("keep existing revocations emptying", () => {
  test("refuse a delivery write that keeps the runtimes' grants", async () => {
    const database = await revokePreviewDelivery({
      prNumber,
      target: "database",
      policyEtag: original,
      accessToken: Redacted.make(token),
      request: (() => {
        let n = 0;
        const kept = {
          version: 1,
          bindings: [{ role: accessor, members: services() }],
        };
        return async () => {
          n += 1;
          return n === 1
            ? json(200, { ...kept, etag: original })
            : json(200, { ...kept, etag: next });
        };
      })(),
      authorize: async () => true,
    });
    expect(database).toBeUndefined();
  });
});
