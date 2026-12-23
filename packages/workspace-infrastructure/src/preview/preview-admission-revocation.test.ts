import { describe, expect, test } from "bun:test";
import {
  previewEnvironmentResources,
  previewFrontendPool,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Redacted from "effect/Redacted";
import { runOnRealClock } from "../real-clock.test-utils";
import type { PreviewAdmissionGrant } from "./preview-admission-revocation";
import {
  revokePreviewAdmission,
  revokePreviewQueueGrants,
} from "./preview-iam-revocation";

runOnRealClock();

const prNumber = 1878;
const sibling = 1879;
const deploymentId = "dpl_Synthetic1878";
const otherDeployment = "dpl_Synthetic1879";
const token = "synthetic-access-token";
const original = "AQID";
const next = "bmV4dA==";
const identityRole = "roles/iam.workloadIdentityUser";
const invokerRole = "roles/run.invoker";

const resourcesOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });
const resources = resourcesOf(prNumber);
const siblingResources = resourcesOf(sibling);

const location = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const versionQuery = "?options.requestedPolicyVersion=3";

const resourceUrl = (grant: PreviewAdmissionGrant, pr = prNumber) => {
  const r = resourcesOf(pr);
  return grant === "frontend"
    ? `https://iam.googleapis.com/v1/projects/deskohub-workspace-sandbox/serviceAccounts/${r.service_accounts["frontend-invoker"]}`
    : `https://run.googleapis.com/v2/${location}/services/${r.services.api}`;
};
const getUrl = (grant: PreviewAdmissionGrant, pr = prNumber) =>
  `${resourceUrl(grant, pr)}:getIamPolicy${versionQuery}`;
const setUrl = (grant: PreviewAdmissionGrant, pr = prNumber) =>
  `${resourceUrl(grant, pr)}:setIamPolicy`;

const principalOf = (deployment: string) =>
  `principal://iam.googleapis.com/${previewFrontendPool}/subject/${deployment}`;
const invokerOf = (
  r: ReturnType<typeof resourcesOf> = resources,
  account: "frontend-invoker" | "tasks-invoker" = "frontend-invoker"
) => `serviceAccount:${r.service_accounts[account]}`;

const roleOf = { frontend: identityRole, api: invokerRole } as const;
const memberOf = (grant: PreviewAdmissionGrant) =>
  grant === "frontend" ? principalOf(deploymentId) : invokerOf();

const text = (status: number, body: string) =>
  new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
const json = <A>(status: number, value: A) =>
  text(status, JSON.stringify(value));

const policy = <B, X>(bindings: ReadonlyArray<B>, extra?: X) => ({
  version: 1,
  etag: original,
  bindings,
  ...extra,
});
const bound = (role: string, members: ReadonlyArray<string>) =>
  policy([{ role, members }]);
const granted = (grant: PreviewAdmissionGrant) =>
  bound(roleOf[grant], [memberOf(grant)]);
const emptied = { version: 1, etag: next };

type Answer = Response | (() => Response);

interface Call {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: ReadonlyArray<ReadonlyArray<string>>;
  readonly body: unknown;
  readonly redirect: string | undefined;
}

/** A synthetic Google that answers in order and records every request. */
const google = (answers: ReadonlyArray<Answer>, log: string[]) => {
  const calls: Call[] = [];
  const request = async (url: string, init: RequestInit) => {
    log.push(url.endsWith(":setIamPolicy") ? "set" : "get");
    calls.push({
      url,
      method: init.method,
      headers: [...new Headers(init.headers)],
      body: init.body,
      redirect: init.redirect,
    });
    const answer = answers[calls.length - 1];
    if (answer === undefined) throw new Error("unexpected request");
    return answer instanceof Response ? answer : answer();
  };
  return { calls, request };
};

const run = <O>(
  grant: PreviewAdmissionGrant,
  answers: ReadonlyArray<Answer>,
  overrides?: O
) => {
  const log: string[] = [];
  const server = google(answers, log);
  let asked = 0;
  const valid = {
    prNumber,
    grant,
    deploymentId,
    policyEtag: original,
    accessToken: Redacted.make(token),
    request: server.request,
    authorize: async () => {
      asked += 1;
      log.push("authorize");
      return true;
    },
  };
  return revokePreviewAdmission(Object.assign({}, valid, overrides)).then(
    (result) => ({
      result,
      calls: server.calls,
      log,
      asked: () => asked,
    })
  );
};

const success = (grant: PreviewAdmissionGrant) => [
  json(200, granted(grant)),
  json(200, emptied),
  json(200, emptied),
];

const grants = ["frontend", "api"] as const;
const readHeaders = [
  ["accept", "application/json"],
  ["authorization", `Bearer ${token}`],
];
const writeHeaders = [...readHeaders, ["content-type", "application/json"]];

describe("revoke one deployment's admission grant", () => {
  test.each([
    ["frontend", "POST"],
    ["api", "GET"],
  ] as const)(
    "clear the exact %s grant under the verified etag",
    async (grant, readMethod) => {
      const { result, calls, log } = await run(grant, success(grant));
      expect(result).toBe(next);
      expect(log).toEqual(["get", "authorize", "set", "get"]);
      const read = {
        url: getUrl(grant),
        method: readMethod,
        headers: readHeaders,
        body: undefined,
        redirect: "error",
      };
      expect(calls).toEqual([
        read,
        {
          url: setUrl(grant),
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

  test("name this PR's own frontend invoker and API service", () => {
    expect(resources.service_accounts["frontend-invoker"].split("@")).toEqual([
      `${resources.environment_id}-front-inv`,
      "deskohub-workspace-sandbox.iam.gserviceaccount.com",
    ]);
    expect(resourceUrl("api")).toEndWith(
      `/services/${resources.environment_id}-api`
    );
  });

  test.each(grants)("omit an absent version for %s", async (grant) => {
    const { version: _, ...unversioned } = granted(grant);
    const { result, calls } = await run(grant, [
      json(200, unversioned),
      json(200, { etag: next }),
      json(200, { etag: next, bindings: [] }),
    ]);
    expect(result).toBe(next);
    expect(calls[1]?.body).toBe(
      JSON.stringify({ policy: { etag: original, bindings: [] } })
    );
  });

  test.each(grants)(
    "ignore caller-supplied paths, roles and members for %s",
    async (grant) => {
      const { result, calls } = await run(grant, success(grant), {
        resource: "https://iam.googleapis.com/v1/projects/other",
        getUrl: "https://example.com/get",
        setUrl: "https://example.com/set",
        getMethod: "GET",
        getBody: "{}",
        role: "roles/owner",
        members: new Set(["allUsers"]),
        path: "projects/other",
      });
      expect(result).toBe(next);
      expect(calls.map((call) => call.url)).toEqual([
        getUrl(grant),
        setUrl(grant),
        getUrl(grant),
      ]);
    }
  );
});

describe("refuse input before any traffic", () => {
  const cases = [
    ["a zero PR", { prNumber: 0 }],
    ["a negative PR", { prNumber: -1878 }],
    ["a fractional PR", { prNumber: 1878.5 }],
    ["a string PR", { prNumber: "1878" }],
    ["a NaN PR", { prNumber: Number.NaN }],
    ["an unsafe PR", { prNumber: 2 ** 53 }],
    ["an overlong PR", { prNumber: 1_000_000_000 }],
    ["an unknown grant", { grant: "queue" }],
    ["a capitalised grant", { grant: "Frontend" }],
    ["an inherited grant", { grant: "toString" }],
    ["a prototype grant", { grant: "__proto__" }],
    ["a missing grant", { grant: undefined }],
    ["a missing deployment", { deploymentId: undefined }],
    ["an empty deployment", { deploymentId: "" }],
    ["a bare deployment prefix", { deploymentId: "dpl_" }],
    ["an unprefixed deployment", { deploymentId: "Synthetic1878" }],
    ["a deployment path", { deploymentId: "dpl_a/../b" }],
    ["a deployment with a newline", { deploymentId: `${deploymentId}\n` }],
    ["a deployment with a space", { deploymentId: "dpl_a b" }],
    ["a non-ASCII deployment", { deploymentId: "dpl_ä" }],
    ["an overlong deployment", { deploymentId: `dpl_${"a".repeat(65)}` }],
    ["a numeric deployment", { deploymentId: 1878 }],
    ["a principal as deployment", { deploymentId: principalOf(deploymentId) }],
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
  ] as const;
  test.each(
    grants.flatMap((grant) =>
      cases.map(([name, overrides]) => [grant, name, overrides] as const)
    )
  )("refuse %s with %s", async (grant, _, overrides) => {
    const { result, calls, asked } = await run(
      grant,
      success(grant),
      overrides
    );
    expect(result).toBeUndefined();
    expect(calls).toEqual([]);
    expect(asked()).toBe(0);
  });

  test("never throw for hostile input", async () => {
    let sent = 0;
    const valid = {
      prNumber,
      grant: "frontend" as const,
      deploymentId,
      policyEtag: original,
      accessToken: Redacted.make(token),
      request: async () => {
        sent += 1;
        return json(200, granted("frontend"));
      },
      authorize: async () => true,
    };
    const hostile = new Proxy(valid, {
      get: () => {
        throw new Error("hostile");
      },
    });
    expect(await revokePreviewAdmission(hostile)).toBeUndefined();
    expect(sent).toBe(0);
  });
});

describe("refuse a policy that is not exactly the one grant", () => {
  const shared: ReadonlyArray<
    readonly [string, (g: PreviewAdmissionGrant) => Answer]
  > = [
    ["a missing policy", () => json(404, { error: { code: 404 } })],
    ["a conflict", () => json(409, { error: { code: 409 } })],
    ["a denied read", () => json(403, { error: { code: 403 } })],
    ["a server error", () => text(500, "")],
    ["a redirect", () => new Response(null, { status: 302 })],
    ["a moved etag", (g) => json(200, { ...granted(g), etag: "BAUG" })],
    [
      "an already empty policy",
      () => json(200, { version: 1, etag: original }),
    ],
    ["an empty bindings list", () => json(200, policy([]))],
    [
      "a duplicated member",
      (g) => json(200, bound(roleOf[g], [memberOf(g), memberOf(g)])),
    ],
    [
      "a duplicated binding",
      (g) =>
        json(
          200,
          policy([
            { role: roleOf[g], members: [memberOf(g)] },
            { role: roleOf[g], members: [memberOf(g)] },
          ])
        ),
    ],
    [
      "another binding as well",
      (g) =>
        json(
          200,
          policy([
            { role: roleOf[g], members: [memberOf(g)] },
            { role: "roles/viewer", members: [memberOf(g)] },
          ])
        ),
    ],
    [
      "the member under another role",
      (g) => json(200, bound("roles/owner", [memberOf(g)])),
    ],
    [
      "the other grant's role",
      (g) =>
        json(
          200,
          bound(g === "frontend" ? invokerRole : identityRole, [memberOf(g)])
        ),
    ],
    [
      "the other grant's member",
      (g) =>
        json(
          200,
          bound(roleOf[g], [
            g === "frontend" ? invokerOf() : principalOf(deploymentId),
          ])
        ),
    ],
    [
      "a public member",
      (g) => json(200, bound(roleOf[g], [memberOf(g), "allUsers"])),
    ],
    [
      "an authenticated-users member",
      (g) =>
        json(200, bound(roleOf[g], [memberOf(g), "allAuthenticatedUsers"])),
    ],
    [
      "a deleted member",
      (g) =>
        json(
          200,
          bound(roleOf[g], [`deleted:${memberOf(g)}?uid=123456789012345678901`])
        ),
    ],
    [
      "a condition",
      (g) =>
        json(
          200,
          policy([
            {
              role: roleOf[g],
              members: [memberOf(g)],
              condition: { title: "t", expression: "true" },
            },
          ])
        ),
    ],
    ["version 3", (g) => json(200, { ...granted(g), version: 3 })],
    [
      "audit configs",
      (g) =>
        json(200, {
          ...granted(g),
          auditConfigs: [{ service: "allServices" }],
        }),
    ],
    ["an unknown key", (g) => json(200, { ...granted(g), kind: "policy" })],
    ["malformed JSON", () => text(200, "{")],
    ["a JSON array", () => json(200, [])],
    ["a non-canonical etag", (g) => json(200, { ...granted(g), etag: "AQI=" })],
    [
      "an oversized body",
      (g) => json(200, { ...granted(g), padding: "x".repeat(70_000) }),
    ],
    [
      "a transport failure",
      () => () => {
        throw new TypeError("fetch failed");
      },
    ],
  ];
  const frontendOnly: ReadonlyArray<readonly [string, Answer]> = [
    [
      "another deployment's principal",
      json(200, bound(identityRole, [principalOf(otherDeployment)])),
    ],
    [
      "another deployment's principal as well",
      json(
        200,
        bound(identityRole, [
          principalOf(deploymentId),
          principalOf(otherDeployment),
        ])
      ),
    ],
    [
      "the whole pool",
      json(
        200,
        bound(identityRole, [
          `principalSet://iam.googleapis.com/${previewFrontendPool}/*`,
        ])
      ),
    ],
    [
      "a service account in place of the principal",
      json(200, bound(identityRole, [invokerOf()])),
    ],
  ];
  const apiOnly: ReadonlyArray<readonly [string, Answer]> = [
    [
      "a sibling PR's frontend invoker",
      json(200, bound(invokerRole, [invokerOf(siblingResources)])),
    ],
    [
      "a sibling PR's frontend invoker as well",
      json(200, bound(invokerRole, [invokerOf(), invokerOf(siblingResources)])),
    ],
    [
      "the tasks invoker",
      json(200, bound(invokerRole, [invokerOf(resources, "tasks-invoker")])),
    ],
    [
      "the tasks invoker as well",
      json(
        200,
        bound(invokerRole, [invokerOf(), invokerOf(resources, "tasks-invoker")])
      ),
    ],
    [
      "the deployment principal directly",
      json(200, bound(invokerRole, [principalOf(deploymentId)])),
    ],
  ];
  const cases = [
    ...grants.flatMap((g) =>
      shared.map(([name, answer]) => [g, name, answer(g)] as const)
    ),
    ...frontendOnly.map(([name, a]) => ["frontend", name, a] as const),
    ...apiOnly.map(([name, a]) => ["api", name, a] as const),
  ];
  test.each(cases)(
    "refuse %s with %s without asking or writing",
    async (grant, _, answer) => {
      const { result, calls, asked } = await run(grant, [answer]);
      expect(result).toBeUndefined();
      expect(asked()).toBe(0);
      expect(calls.map((call) => call.url)).toEqual([getUrl(grant)]);
    }
  );

  test.each(grants)(
    "refuse %s when the caller verified another etag",
    async (grant) => {
      const { result, calls, asked } = await run(grant, success(grant), {
        policyEtag: "BAUG",
      });
      expect(result).toBeUndefined();
      expect(asked()).toBe(0);
      expect(calls).toHaveLength(1);
    }
  );

  test("refuse the frontend grant of another deployment", async () => {
    const { result, asked } = await run("frontend", success("frontend"), {
      deploymentId: otherDeployment,
    });
    expect(result).toBeUndefined();
    expect(asked()).toBe(0);
  });

  test("refuse a request answer that is not a response", async () => {
    let sent = 0;
    const { result, asked } = await run("api", [], {
      request: async () => {
        sent += 1;
        return { status: 200, text: async () => "{}" };
      },
    });
    expect(result).toBeUndefined();
    expect(sent).toBe(1);
    expect(asked()).toBe(0);
  });
});

describe("write only with a literal permission", () => {
  const answers = [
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
  ] as const;
  test.each(grants.flatMap((g) => answers.map(([n, a]) => [g, n, a] as const)))(
    "refuse %s with %s",
    async (grant, _, authorize) => {
      let asked = 0;
      const { result, calls } = await run(grant, success(grant), {
        authorize: () => {
          asked += 1;
          return authorize();
        },
      });
      expect(result).toBeUndefined();
      expect(asked).toBe(1);
      expect(calls.map((call) => call.url)).toEqual([getUrl(grant)]);
    }
  );
});

describe("accept only an exact empty write at a new etag", () => {
  const cases: ReadonlyArray<
    readonly [string, (g: PreviewAdmissionGrant) => Answer]
  > = [
    [
      "a conflict",
      () => json(409, { error: { code: 409, status: "ABORTED" } }),
    ],
    ["a failed precondition", () => json(412, { error: { code: 412 } })],
    ["a server error", () => text(500, "")],
    ["a redirect", () => new Response(null, { status: 307 })],
    ["the unchanged etag", () => json(200, { version: 1, etag: original })],
    ["a non-canonical etag", () => json(200, { version: 1, etag: "bmV4dA" })],
    [
      "the remaining grant",
      (g) =>
        json(200, {
          ...emptied,
          bindings: [{ role: roleOf[g], members: [memberOf(g)] }],
        }),
    ],
    [
      "a new binding",
      () =>
        json(200, {
          ...emptied,
          bindings: [{ role: "roles/viewer", members: ["allUsers"] }],
        }),
    ],
    ["version 3", () => json(200, { version: 3, etag: next })],
    ["an unknown key", () => json(200, { ...emptied, kind: "policy" })],
    ["malformed JSON", () => text(200, "")],
    [
      "an oversized body",
      () => json(200, { ...emptied, pad: "x".repeat(70_000) }),
    ],
    [
      "a lost answer",
      () => () => {
        throw new TypeError("socket hang up");
      },
    ],
  ];
  test.each(
    grants.flatMap((g) => cases.map(([n, a]) => [g, n, a(g)] as const))
  )("refuse %s with %s without retry or readback", async (grant, _, answer) => {
    const { result, calls, asked } = await run(grant, [
      json(200, granted(grant)),
      answer,
      json(200, emptied),
    ]);
    expect(result).toBeUndefined();
    expect(asked()).toBe(1);
    expect(calls.map((call) => call.url)).toEqual([
      getUrl(grant),
      setUrl(grant),
    ]);
  });
});

describe("require a matching independent readback", () => {
  const cases: ReadonlyArray<
    readonly [string, (g: PreviewAdmissionGrant) => Answer]
  > = [
    ["another etag", () => json(200, { version: 1, etag: "BAUG" })],
    ["the original policy", (g) => json(200, granted(g))],
    [
      "a restored grant",
      (g) =>
        json(200, {
          ...emptied,
          bindings: [{ role: roleOf[g], members: [memberOf(g)] }],
        }),
    ],
    ["a missing version", () => json(200, { etag: next })],
    ["a missing policy", () => json(404, { error: { code: 404 } })],
    ["malformed JSON", () => text(200, "{")],
    [
      "a transport failure",
      () => () => {
        throw new TypeError("fetch failed");
      },
    ],
  ];
  test.each(
    grants.flatMap((g) => cases.map(([n, a]) => [g, n, a(g)] as const))
  )("refuse %s with %s", async (grant, _, answer) => {
    const { result, calls } = await run(grant, [
      json(200, granted(grant)),
      json(200, emptied),
      answer,
    ]);
    expect(result).toBeUndefined();
    expect(calls.map((call) => call.url)).toEqual([
      getUrl(grant),
      setUrl(grant),
      getUrl(grant),
    ]);
  });
});

describe("leak nothing but the new etag", () => {
  test.each(grants)(
    "return no part of Google's refusal for %s",
    async (grant) => {
      const secret = "synthetic-sensitive-detail";
      const { result } = await run(grant, [
        json(200, granted(grant)),
        json(400, { error: { code: 400, message: secret } }),
      ]);
      expect(result).toBeUndefined();
    }
  );

  test.each(grants)(
    "send the token only as a bearer header for %s",
    async (grant) => {
      const { calls } = await run(grant, success(grant));
      for (const call of calls) {
        expect(call.url).not.toContain(token);
        expect(String(call.body)).not.toContain(token);
      }
    }
  );
});

describe("isolate siblings and duplicate calls", () => {
  test.each(grants)("touch only this PR's %s resource", async (grant) => {
    const { calls } = await run(grant, success(grant));
    for (const call of calls) {
      expect([getUrl(grant), setUrl(grant)]).toContain(call.url);
      expect(call.url).not.toContain(siblingResources.environment_id);
    }
    expect(resourceUrl(grant)).not.toBe(resourceUrl(grant, sibling));
  });

  test.each(grants)(
    "revoke a sibling PR's %s grant on its own resource",
    async (grant) => {
      const siblingMember =
        grant === "frontend"
          ? principalOf(deploymentId)
          : invokerOf(siblingResources);
      const { result, calls } = await run(
        grant,
        [
          json(200, bound(roleOf[grant], [siblingMember])),
          json(200, emptied),
          json(200, emptied),
        ],
        { prNumber: sibling }
      );
      expect(result).toBe(next);
      expect(calls[0]?.url).toBe(getUrl(grant, sibling));
    }
  );

  test("refuse a repeat once the grant is already gone", async () => {
    const first = await run("api", success("api"));
    expect(first.result).toBe(next);
    const again = await run("api", [json(200, emptied)], { policyEtag: next });
    expect(again.result).toBeUndefined();
    expect(again.asked()).toBe(0);
    expect(again.calls).toHaveLength(1);
  });

  test("refuse colliding invocations on a resource in flight", async () => {
    let release: (allowed: boolean) => void = () => undefined;
    const first = run("frontend", success("frontend"), {
      authorize: () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    });
    await Bun.sleep(10);

    // The same grant, and another deployment's grant on the same account.
    const duplicate = await run("frontend", success("frontend"));
    expect(duplicate.result).toBeUndefined();
    expect(duplicate.calls).toEqual([]);
    const collision = await run("frontend", success("frontend"), {
      deploymentId: otherDeployment,
    });
    expect(collision.result).toBeUndefined();
    expect(collision.calls).toEqual([]);

    // Other resources stay free: this PR's API, a sibling PR, a queue.
    expect((await run("api", success("api"))).result).toBe(next);
    const otherPr = await run(
      "frontend",
      [json(200, granted("frontend")), json(200, emptied), json(200, emptied)],
      { prNumber: sibling }
    );
    expect(otherPr.result).toBe(next);
    const topic = "workspace-reservation-hold-cleanup";
    let queueCalls = 0;
    const queueResult = await revokePreviewQueueGrants({
      prNumber,
      topic,
      policyEtag: original,
      accessToken: Redacted.make(token),
      request: async (url) =>
        url.endsWith(":setIamPolicy") || queueCalls++ > 0
          ? json(200, emptied)
          : json(
              200,
              bound("roles/cloudtasks.enqueuer", [
                `serviceAccount:${resources.service_accounts.api}`,
              ])
            ),
      authorize: async () => true,
    });
    expect(queueResult).toBe(next);

    release(true);
    expect((await first).result).toBe(next);
    expect((await run("frontend", success("frontend"))).result).toBe(next);
  });
});
