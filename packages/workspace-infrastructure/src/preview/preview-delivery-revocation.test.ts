import { describe, expect, test } from "bun:test";
import {
  previewCloudTasksAgent,
  previewSandboxProjectNumber,
  previewServiceLogicalIds,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Redacted from "effect/Redacted";
import { runOnRealClock } from "../real-clock.test-utils";
import type { PreviewDeliveryTarget } from "./preview-delivery-revocation";
import {
  type Answer,
  accountMember,
  bindingsOf,
  createGrants,
  deliveryTargets,
  emptied,
  etagCounter,
  fixtureOf,
  type Grant,
  granted,
  json,
  next,
  original,
  policy,
  prNumber,
  resourcesOf,
  roles,
  run,
  type StoredPolicy,
  sibling,
  success,
  text,
  token,
} from "./preview-delivery-revocation.test-utils";
import { previewFoundationPolicy } from "./preview-foundation-policy";
import { revokePreviewDelivery } from "./preview-iam-revocation";
import { previewInitialServicePolicy } from "./preview-initial-service-policy";

runOnRealClock();

const deploymentId = "dpl_Synthetic1878";
const readHeaders = [
  ["accept", "application/json"],
  ["authorization", `Bearer ${token}`],
];
const writeHeaders = [...readHeaders, ["content-type", "application/json"]];

const urlsOf = (target: PreviewDeliveryTarget, pr = prNumber) => {
  const { getUrl, setUrl } = fixtureOf(target, pr);
  return { getUrl, setUrl };
};

/** The fixture's grants with roles and members in reverse order. */
const shuffled = (target: PreviewDeliveryTarget) =>
  bindingsOf([...fixtureOf(target).grants].reverse()).map((b) => ({
    role: b.role,
    members: [...b.members].reverse(),
  }));

describe("revoke one delivery resource's grants", () => {
  test.each(deliveryTargets)(
    "clear every grant on %s in one write under the verified etag",
    async (target) => {
      const { getUrl, setUrl, readMethod } = fixtureOf(target);
      const { result, calls, log } = await run(target, success(target));
      expect(result).toBe(next);
      expect(log).toEqual(["get", "authorize", "set", "get"]);
      const read = {
        url: getUrl,
        method: readMethod,
        headers: readHeaders,
        body: undefined,
        redirect: "error",
      };
      expect(calls).toEqual([
        read,
        {
          url: setUrl,
          method: "POST",
          headers: writeHeaders,
          body: JSON.stringify({
            policy: { etag: original, bindings: [], version: 1 },
          }),
          redirect: "error",
        },
        read,
      ]);
    }
  );

  test("name the expected grants for each resource", () => {
    const r = resourcesOf(prNumber);
    expect(fixtureOf("tasks-worker").grants).toEqual([
      [roles.invoker, `serviceAccount:${r.service_accounts["tasks-invoker"]}`],
    ]);
    expect(fixtureOf("scheduler-worker").grants).toEqual([
      [
        roles.invoker,
        `serviceAccount:${r.service_accounts["scheduler-invoker"]}`,
      ],
    ]);
    expect(fixtureOf("database").grants.map(([role]) => role)).toEqual([
      roles.accessor,
      roles.accessor,
    ]);
    expect(fixtureOf("settings").grants).toEqual([
      [roles.accessor, accountMember("api")],
      [roles.accessor, accountMember("worker")],
    ]);
    expect(fixtureOf("settings").resourceUrl).not.toBe(
      fixtureOf("database").resourceUrl
    );
    expect(fixtureOf("settings").resourceUrl).toEndWith(
      `/${r.environment_id}-settings`
    );
    expect(fixtureOf("tasks-invoker").grants).toContainEqual([
      roles.tokenCreator,
      previewCloudTasksAgent,
    ]);
  });

  test.each(deliveryTargets)(
    "accept %s's roles and members in any order and an absent version",
    async (target) => {
      const { result, calls } = await run(target, [
        json(200, { etag: original, bindings: shuffled(target) }),
        json(200, { etag: next }),
        json(200, { etag: next, bindings: [] }),
      ]);
      expect(result).toBe(next);
      expect(calls[1]?.body).toBe(
        JSON.stringify({ policy: { etag: original, bindings: [] } })
      );
    }
  );
});

describe("match the first create exactly", () => {
  /** Serves the stored policy and empties it on a set, like Google. */
  const store = (stored: StoredPolicy, etags: () => string) => {
    const calls: { url: string; method?: string; body: unknown }[] = [];
    const request = async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method, body: init.body });
      if (url.endsWith(":setIamPolicy")) {
        stored.etag = etags();
        stored.bindings = [];
      }
      return json(200, stored);
    };
    return { calls, request };
  };

  const revokeStored = async (
    target: PreviewDeliveryTarget,
    stored: StoredPolicy,
    etags: () => string
  ) => {
    const server = store(stored, etags);
    const result = await revokePreviewDelivery({
      prNumber,
      target,
      policyEtag: stored.etag,
      accessToken: Redacted.make(token),
      request: server.request,
      authorize: async () => true,
    });
    return { result, calls: server.calls };
  };

  const fresh = (): StoredPolicy => ({ etag: original, bindings: [] });

  test("revoke the policy the foundation confirmed, at its URLs", async () => {
    const etags = etagCounter();
    const creation = previewFoundationPolicy(prNumber);
    const database = fixtureOf("database");
    const settings = fixtureOf("settings");
    const invoker = fixtureOf("tasks-invoker");
    const secret = fresh();
    const signer = fresh();
    const account = fresh();
    // Shuffled grant order: the policies only differ in member order.
    createGrants(
      creation,
      database,
      [...database.grants].reverse(),
      secret,
      etags
    );
    createGrants(
      creation,
      invoker,
      [...invoker.grants].reverse(),
      account,
      etags
    );
    expect(creation.confirmed()).toBeUndefined();
    createGrants(
      creation,
      settings,
      [...settings.grants].reverse(),
      signer,
      etags
    );
    expect(creation.confirmed()).toEqual({
      access: secret.etag,
      settingsAccess: signer.etag,
      invoker: account.etag,
    });

    for (const [target, stored] of [
      ["database", secret],
      ["settings", signer],
      ["tasks-invoker", account],
    ] as const) {
      const before = stored.etag;
      const { getUrl, setUrl, readMethod } = fixtureOf(target);
      const { result, calls } = await revokeStored(target, stored, etags);
      expect(result).toBe(stored.etag);
      expect(result).not.toBe(before);
      expect(calls.map(({ url, method }) => [url, method])).toEqual([
        [getUrl, readMethod],
        [setUrl, "POST"],
        [getUrl, readMethod],
      ]);
    }
  });

  test.each(["tasks-worker", "scheduler-worker"] as const)(
    "revoke the %s grant the first service rollout confirmed",
    async (target) => {
      const etags = etagCounter();
      const creation = previewInitialServicePolicy({ prNumber, deploymentId });
      const fixture = fixtureOf(target);
      const stored = fresh();
      createGrants(creation, fixture, fixture.grants, stored, etags);
      expect(creation.invokerEtag(previewServiceLogicalIds[target])).toBe(
        stored.etag
      );
      const { result, calls } = await revokeStored(target, stored, etags);
      expect(result).toBe(stored.etag);
      expect(calls.map(({ url }) => url)).toEqual([
        fixture.getUrl,
        fixture.setUrl,
        fixture.getUrl,
      ]);
    }
  );

  test("refuse any grant the first create would not write", () => {
    const creation = previewFoundationPolicy(prNumber);
    const database = fixtureOf("database");
    const foreign: Grant = [roles.accessor, accountMember("api", sibling)];
    expect(() =>
      createGrants(creation, database, [foreign], fresh(), etagCounter())
    ).toThrow();
  });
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
    ["an unknown target", { target: "api" }],
    ["the settings secret step ID", { target: "settings-secret" }],
    ["the settings access step ID", { target: "settings-access" }],
    ["another secret purpose", { target: "dotypos-client-id" }],
    ["a generic secret target", { target: "secret" }],
    ["the frontend invoker", { target: "frontend-invoker" }],
    ["the scheduler invoker", { target: "scheduler-invoker" }],
    ["an inherited target", { target: "toString" }],
    ["a prototype target", { target: "__proto__" }],
    ["a missing target", { target: undefined }],
    ["a target object", { target: { toString: (): string => "database" } }],
    ["a missing etag", { policyEtag: undefined }],
    ["an empty etag", { policyEtag: "" }],
    ["an unpadded etag", { policyEtag: "AQ" }],
    ["a url-safe etag", { policyEtag: "_/8=" }],
    ["a non-canonical etag", { policyEtag: "AB==" }],
    ["an etag with a newline", { policyEtag: `${original}\n` }],
    ["a plain token", { accessToken: token }],
    ["a malformed token", { accessToken: Redacted.make("bad token") }],
    ["an empty token", { accessToken: Redacted.make("") }],
    ["no request", { request: undefined }],
    ["no authorize", { authorize: true }],
  ])("refuse %s", async (_, overrides) => {
    for (const target of deliveryTargets) {
      const { result, calls, asked } = await run(
        target,
        success(target),
        overrides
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
      target: "database" as const,
      policyEtag: original,
      accessToken: Redacted.make(token),
      request: async () => {
        sent += 1;
        return json(200, granted("database"));
      },
      authorize: async () => true,
    };
    const hostile = new Proxy(valid, {
      get: () => {
        throw new Error("hostile");
      },
    });
    expect(await revokePreviewDelivery(hostile)).toBeUndefined();
    expect(sent).toBe(0);
  });
});

describe("refuse a policy that is not exactly the resource's grants", () => {
  const r = resourcesOf(prNumber);
  const api = accountMember("api");
  const worker = accountMember("worker");
  const tasksInvoker = accountMember("tasks-invoker");
  const schedulerInvoker = accountMember("scheduler-invoker");
  const b = (role: string, members: ReadonlyArray<string>) => ({
    role,
    members,
  });
  const bound = (...bindings: ReadonlyArray<unknown>) =>
    json(200, policy(bindings));

  const cases: ReadonlyArray<readonly [string, PreviewDeliveryTarget, Answer]> =
    [
      ["a missing policy", "database", json(404, { error: { code: 404 } })],
      [
        "a missing settings policy",
        "settings",
        json(404, { error: { code: 404 } }),
      ],
      ["a conflict", "tasks-invoker", json(409, { error: { code: 409 } })],
      ["a denied read", "tasks-worker", json(403, { error: { code: 403 } })],
      ["a server error", "scheduler-worker", text(500, "")],
      ["a redirect", "database", new Response(null, { status: 302 })],
      [
        "a moved etag",
        "database",
        json(200, { ...granted("database"), etag: "BAUG" }),
      ],
      [
        "a stale settings etag",
        "settings",
        json(200, { ...granted("settings"), etag: "BAUG" }),
      ],
      ["an already empty policy", "tasks-worker", json(200, emptied)],
      ["an already empty settings policy", "settings", json(200, emptied)],
      ["an empty bindings list", "tasks-invoker", bound()],
      // Missing grants.
      ["only the api accessor", "database", bound(b(roles.accessor, [api]))],
      [
        "only the worker accessor",
        "database",
        bound(b(roles.accessor, [worker])),
      ],
      [
        "only the api settings accessor",
        "settings",
        bound(b(roles.accessor, [api])),
      ],
      [
        "only the worker settings accessor",
        "settings",
        bound(b(roles.accessor, [worker])),
      ],
      [
        "no token creator",
        "tasks-invoker",
        bound(b(roles.actAs, [api, worker])),
      ],
      [
        "only the token creator",
        "tasks-invoker",
        bound(b(roles.tokenCreator, [previewCloudTasksAgent])),
      ],
      [
        "one act-as runtime missing",
        "tasks-invoker",
        bound(
          b(roles.actAs, [api]),
          b(roles.tokenCreator, [previewCloudTasksAgent])
        ),
      ],
      // Wrong grants.
      [
        "the scheduler invoker on the tasks worker",
        "tasks-worker",
        bound(b(roles.invoker, [schedulerInvoker])),
      ],
      [
        "the tasks invoker on the scheduler worker",
        "scheduler-worker",
        bound(b(roles.invoker, [tasksInvoker])),
      ],
      [
        "the frontend invoker on a worker",
        "tasks-worker",
        bound(b(roles.invoker, [accountMember("frontend-invoker")])),
      ],
      [
        "the invoker under another role",
        "tasks-worker",
        bound(b("roles/run.developer", [tasksInvoker])),
      ],
      [
        "swapped invoker roles",
        "tasks-invoker",
        bound(
          b(roles.tokenCreator, [api, worker]),
          b(roles.actAs, [previewCloudTasksAgent])
        ),
      ],
      [
        "the agent as an act-as member",
        "tasks-invoker",
        bound(
          b(roles.actAs, [api, previewCloudTasksAgent]),
          b(roles.tokenCreator, [previewCloudTasksAgent])
        ),
      ],
      // Extra grants.
      [
        "both worker invokers",
        "tasks-worker",
        bound(b(roles.invoker, [tasksInvoker, schedulerInvoker])),
      ],
      [
        "a public invoker",
        "scheduler-worker",
        bound(b(roles.invoker, [schedulerInvoker, "allUsers"])),
      ],
      [
        "an extra accessor",
        "database",
        bound(b(roles.accessor, [api, worker, tasksInvoker])),
      ],
      [
        "an extra settings accessor",
        "settings",
        bound(b(roles.accessor, [api, worker, tasksInvoker])),
      ],
      [
        "another role",
        "database",
        bound(
          b(roles.accessor, [api, worker]),
          b("roles/secretmanager.viewer", [api])
        ),
      ],
      [
        "another settings role",
        "settings",
        bound(
          b(roles.accessor, [api, worker]),
          b("roles/secretmanager.viewer", [api])
        ),
      ],
      [
        "the agent acting as the invoker too",
        "tasks-invoker",
        bound(
          b(roles.actAs, [api, worker, previewCloudTasksAgent]),
          b(roles.tokenCreator, [previewCloudTasksAgent])
        ),
      ],
      [
        "an extra token creator",
        "tasks-invoker",
        bound(
          b(roles.actAs, [api, worker]),
          b(roles.tokenCreator, [
            previewCloudTasksAgent,
            "allAuthenticatedUsers",
          ])
        ),
      ],
      // Foreign grants.
      [
        "a sibling PR's exact accessors",
        "database",
        json(200, granted("database", sibling)),
      ],
      [
        "a sibling PR's exact settings accessors",
        "settings",
        json(200, granted("settings", sibling)),
      ],
      [
        "a sibling PR's worker invoker",
        "tasks-worker",
        json(200, granted("tasks-worker", sibling)),
      ],
      [
        "a sibling PR's exact invoker grants",
        "tasks-invoker",
        json(200, granted("tasks-invoker", sibling)),
      ],
      [
        "a sibling accessor as well",
        "database",
        bound(b(roles.accessor, [api, worker, accountMember("api", sibling)])),
      ],
      [
        "a sibling settings accessor as well",
        "settings",
        bound(b(roles.accessor, [api, worker, accountMember("api", sibling)])),
      ],
      [
        "another project's tasks agent",
        "tasks-invoker",
        bound(
          b(roles.actAs, [api, worker]),
          b(roles.tokenCreator, [
            previewCloudTasksAgent.replace(previewSandboxProjectNumber, "1"),
          ])
        ),
      ],
      [
        "a deleted runtime",
        "database",
        bound(
          b(roles.accessor, [
            api,
            `deleted:${worker}?uid=123456789012345678901`,
          ])
        ),
      ],
      // Duplicates.
      [
        "a duplicated member",
        "tasks-worker",
        bound(b(roles.invoker, [tasksInvoker, tasksInvoker])),
      ],
      [
        "a duplicated runtime in place of the other",
        "database",
        bound(b(roles.accessor, [api, api])),
      ],
      [
        "a duplicated settings runtime in place of the other",
        "settings",
        bound(b(roles.accessor, [worker, worker])),
      ],
      [
        "a duplicated binding",
        "tasks-worker",
        bound(
          b(roles.invoker, [tasksInvoker]),
          b(roles.invoker, [tasksInvoker])
        ),
      ],
      [
        "a role split across two bindings",
        "database",
        bound(b(roles.accessor, [api]), b(roles.accessor, [worker])),
      ],
      [
        "a settings role split across two bindings",
        "settings",
        bound(b(roles.accessor, [api]), b(roles.accessor, [worker])),
      ],
      [
        "a duplicated act-as binding in place of the token creator",
        "tasks-invoker",
        bound(b(roles.actAs, [api, worker]), b(roles.actAs, [worker, api])),
      ],
      [
        "a split role in place of the token creator",
        "tasks-invoker",
        bound(b(roles.actAs, [api]), b(roles.actAs, [worker])),
      ],
      // Shape.
      [
        "a condition",
        "tasks-invoker",
        bound(b(roles.actAs, [api, worker]), {
          ...b(roles.tokenCreator, [previewCloudTasksAgent]),
          condition: { title: "t", expression: "true" },
        }),
      ],
      [
        "version 3",
        "database",
        json(200, { ...granted("database"), version: 3 }),
      ],
      [
        "audit configs",
        "tasks-worker",
        json(200, {
          ...granted("tasks-worker"),
          auditConfigs: [{ service: "allServices" }],
        }),
      ],
      [
        "an unknown key",
        "scheduler-worker",
        json(200, { ...granted("scheduler-worker"), kind: "policy" }),
      ],
      ["malformed JSON", "database", text(200, "{")],
      ["a JSON array", "tasks-invoker", json(200, [])],
      [
        "a non-canonical etag",
        "tasks-invoker",
        json(200, { ...granted("tasks-invoker"), etag: "AQI=" }),
      ],
      [
        "an oversized body",
        "database",
        json(200, { ...granted("database"), padding: "x".repeat(70_000) }),
      ],
      [
        "a transport failure",
        "tasks-worker",
        () => {
          throw new TypeError("fetch failed");
        },
      ],
    ];
  test.each(cases)(
    "refuse %s without asking or writing",
    async (_, target, answer) => {
      const { result, calls, asked } = await run(target, [answer]);
      expect(result).toBeUndefined();
      expect(asked()).toBe(0);
      expect(calls.map((call) => call.url)).toEqual([urlsOf(target).getUrl]);
    }
  );

  test("hold distinct PR resources", () => {
    expect(r.environment_id).not.toBe(resourcesOf(sibling).environment_id);
  });

  test("refuse another etag than the caller verified", async () => {
    const { result, calls, asked } = await run(
      "tasks-invoker",
      success("tasks-invoker"),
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
    const { result, calls } = await run("database", success("database"), {
      authorize: () => {
        asked += 1;
        return authorize();
      },
    });
    expect(result).toBeUndefined();
    expect(asked).toBe(1);
    expect(calls.map((call) => call.url)).toEqual([urlsOf("database").getUrl]);
  });
});

describe("accept only an exact empty write at a new etag", () => {
  const cases: ReadonlyArray<[string, Answer]> = [
    ["a conflict", json(409, { error: { code: 409, status: "ABORTED" } })],
    ["a failed precondition", json(412, { error: { code: 412 } })],
    ["a server error", text(500, "")],
    ["a redirect", new Response(null, { status: 307 })],
    ["the unchanged etag", json(200, { version: 1, etag: original })],
    ["a non-canonical etag", json(200, { version: 1, etag: "bmV4dA" })],
    [
      "a remaining binding",
      json(200, {
        ...emptied,
        bindings: [
          { role: roles.tokenCreator, members: [previewCloudTasksAgent] },
        ],
      }),
    ],
    ["version 3", json(200, { version: 3, etag: next })],
    ["an unknown key", json(200, { ...emptied, kind: "policy" })],
    ["malformed JSON", text(200, "")],
    [
      "a lost answer",
      () => {
        throw new TypeError("socket hang up");
      },
    ],
  ];
  test.each(cases)("refuse %s without retry or readback", async (_, answer) => {
    const { getUrl, setUrl } = urlsOf("tasks-invoker");
    const { result, calls, asked } = await run("tasks-invoker", [
      json(200, granted("tasks-invoker")),
      answer,
      json(200, emptied),
    ]);
    expect(result).toBeUndefined();
    expect(asked()).toBe(1);
    expect(calls.map((call) => call.url)).toEqual([getUrl, setUrl]);
  });
});

describe("require a matching independent readback", () => {
  const cases: ReadonlyArray<[string, Answer]> = [
    ["another etag", json(200, { version: 1, etag: "BAUG" })],
    ["the original etag", json(200, granted("database"))],
    [
      "a restored accessor",
      json(200, {
        ...emptied,
        bindings: [{ role: roles.accessor, members: [accountMember("api")] }],
      }),
    ],
    ["a missing version", json(200, { etag: next })],
    ["a missing policy", json(404, { error: { code: 404 } })],
    ["malformed JSON", text(200, "{")],
    [
      "a transport failure",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ];
  test.each(cases)("refuse %s without another write", async (_, answer) => {
    const { getUrl, setUrl } = urlsOf("database");
    const { result, calls, asked } = await run("database", [
      json(200, granted("database")),
      json(200, emptied),
      answer,
    ]);
    expect(result).toBeUndefined();
    expect(asked()).toBe(1);
    expect(calls.map((call) => call.url)).toEqual([getUrl, setUrl, getUrl]);
  });
});

describe("isolate resources", () => {
  test("touch only this PR's selected resource", async () => {
    const sib = resourcesOf(sibling);
    for (const target of deliveryTargets) {
      const { getUrl, setUrl } = urlsOf(target);
      const { calls } = await run(target, success(target));
      for (const call of calls) {
        expect([getUrl, setUrl]).toContain(call.url);
        expect(call.url).not.toContain(sib.environment_id);
      }
    }
    const all = deliveryTargets.flatMap((t) => Object.values(urlsOf(t)));
    expect(new Set(all).size).toBe(all.length);
  });

  test("refuse a second invocation on a resource in flight", async () => {
    let release: (allowed: boolean) => void = () => undefined;
    const first = run("tasks-invoker", success("tasks-invoker"), {
      authorize: () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    });
    await Bun.sleep(10);
    const second = await run("tasks-invoker", success("tasks-invoker"));
    expect(second.result).toBeUndefined();
    expect(second.calls).toEqual([]);

    for (const other of [
      "tasks-worker",
      "scheduler-worker",
      "database",
      "settings",
    ] as const) {
      expect((await run(other, success(other))).result).toBe(next);
    }
    const otherPr = await run(
      "tasks-invoker",
      success("tasks-invoker", sibling),
      { prNumber: sibling }
    );
    expect(otherPr.result).toBe(next);
    expect(otherPr.calls[0]?.url).toBe(urlsOf("tasks-invoker", sibling).getUrl);

    release(true);
    expect((await first).result).toBe(next);
    expect((await run("tasks-invoker", success("tasks-invoker"))).result).toBe(
      next
    );
  });

  test("isolate in-flight settings revocation from database and sibling PR", async () => {
    let release: (allowed: boolean) => void = () => undefined;
    const first = run("settings", success("settings"), {
      authorize: () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    });
    await Bun.sleep(10);
    const second = await run("settings", success("settings"));
    expect(second.result).toBeUndefined();
    expect(second.calls).toEqual([]);

    const db = await run("database", success("database"));
    expect(db.result).toBe(next);
    expect(db.calls[0]?.url).toBe(urlsOf("database").getUrl);

    const otherPr = await run("settings", success("settings", sibling), {
      prNumber: sibling,
    });
    expect(otherPr.result).toBe(next);
    expect(otherPr.calls[0]?.url).toBe(urlsOf("settings", sibling).getUrl);

    release(true);
    expect((await first).result).toBe(next);
    expect((await run("settings", success("settings"))).result).toBe(next);
  });
});
