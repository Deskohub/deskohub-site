import { describe, expect, test } from "bun:test";
import {
  previewEnvironmentResources,
  previewQueueEnqueuers,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Redacted from "effect/Redacted";
import { runOnRealClock } from "../real-clock.test-utils";
import type { PreviewQueueTopic } from "./preview-environment-queues";
import { revokePreviewQueueGrants } from "./preview-iam-revocation";

runOnRealClock();

const prNumber = 1878;
const sibling = 1879;
const token = "synthetic-access-token";
const original = "AQID";
const next = "bmV4dA==";
const role = "roles/cloudtasks.enqueuer";

const resourcesOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });
const resources = resourcesOf(prNumber);
const siblingResources = resourcesOf(sibling);

const queueUrl = (pr: number, topic: PreviewQueueTopic) => {
  const r = resourcesOf(pr);
  return `https://cloudtasks.googleapis.com/v2/projects/${r.project}/locations/${r.region}/queues/${r.queues[topic]}`;
};
const getUrl = (topic: PreviewQueueTopic, pr = prNumber) =>
  `${queueUrl(pr, topic)}:getIamPolicy`;
const setUrl = (topic: PreviewQueueTopic, pr = prNumber) =>
  `${queueUrl(pr, topic)}:setIamPolicy`;

const memberOf = (
  runtime: "api" | "worker",
  r: ReturnType<typeof resourcesOf> = resources
) => `serviceAccount:${r.service_accounts[runtime]}`;
const membersOf = (topic: PreviewQueueTopic, r = resources) =>
  previewQueueEnqueuers[topic].map((runtime) => memberOf(runtime, r));

const both: PreviewQueueTopic = "workspace-paid-fulfillment";
const workerOnly: PreviewQueueTopic = "workspace-email-automation-unit";
const apiOnly: PreviewQueueTopic = "workspace-reservation-hold-cleanup";

const text = (status: number, body: string) =>
  new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
const json = <A>(status: number, value: A) =>
  text(status, JSON.stringify(value));

const binding = <X>(members: ReadonlyArray<string>, extra?: X) => ({
  role,
  members,
  ...extra,
});
const policy = <B, X>(bindings: ReadonlyArray<B>, extra?: X) => ({
  version: 1,
  etag: original,
  bindings,
  ...extra,
});
const granted = (topic: PreviewQueueTopic) =>
  policy([binding(membersOf(topic))]);
const emptied = { version: 1, etag: next };

type Answer = Response | (() => Response);

interface Call {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: ReadonlyArray<ReadonlyArray<string>>;
  readonly body: string;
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
      body: String(init.body),
      redirect: init.redirect,
    });
    const answer = answers[calls.length - 1];
    if (answer === undefined) throw new Error("unexpected request");
    return answer instanceof Response ? answer : answer();
  };
  return { calls, request };
};

const run = <O>(
  topic: PreviewQueueTopic,
  answers: ReadonlyArray<Answer>,
  overrides?: O
) => {
  const log: string[] = [];
  const server = google(answers, log);
  let asked = 0;
  const valid = {
    prNumber,
    topic,
    policyEtag: original,
    accessToken: Redacted.make(token),
    request: server.request,
    authorize: async () => {
      asked += 1;
      log.push("authorize");
      return true;
    },
  };
  return revokePreviewQueueGrants(Object.assign({}, valid, overrides)).then(
    (result) => ({
      result,
      calls: server.calls,
      log,
      asked: () => asked,
    })
  );
};

const success = (topic: PreviewQueueTopic) => [
  json(200, granted(topic)),
  json(200, emptied),
  json(200, emptied),
];

describe("revoke a preview queue's enqueue grants", () => {
  test.each([...previewQueueTopics])(
    "clear the exact producers of %s under the verified etag",
    async (topic) => {
      const { result, calls, log } = await run(topic, success(topic));
      expect(result).toBe(next);
      expect(log).toEqual(["get", "authorize", "set", "get"]);
      const headers = [
        ["accept", "application/json"],
        ["authorization", `Bearer ${token}`],
        ["content-type", "application/json"],
      ];
      const read = {
        url: getUrl(topic),
        method: "POST",
        headers,
        body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }),
        redirect: "error",
      };
      expect(calls).toEqual([
        read,
        {
          url: setUrl(topic),
          method: "POST",
          headers,
          body: JSON.stringify({
            policy: { etag: original, bindings: [], version: 1 },
          }),
          redirect: "error",
        },
        read,
      ]);
    }
  );

  test("cover worker-only, api-only and two-producer queues", () => {
    expect(membersOf(workerOnly)).toEqual([memberOf("worker")]);
    expect(membersOf(apiOnly)).toEqual([memberOf("api")]);
    expect(membersOf(both).sort()).toEqual(
      [memberOf("api"), memberOf("worker")].sort()
    );
  });

  test("accept members in any order and omit an absent version", async () => {
    const reordered = {
      etag: original,
      bindings: [binding([...membersOf(both)].reverse())],
    };
    const { result, calls } = await run(both, [
      json(200, reordered),
      json(200, { etag: next }),
      json(200, { etag: next, bindings: [] }),
    ]);
    expect(result).toBe(next);
    expect(calls[1]?.body).toBe(
      JSON.stringify({ policy: { etag: original, bindings: [] } })
    );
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
    ["an unknown topic", { topic: "workspace-unknown" }],
    ["an inherited topic", { topic: "toString" }],
    ["a prototype topic", { topic: "__proto__" }],
    ["a queue suffix as topic", { topic: "paid-fulfillment" }],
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
    const { result, calls, asked } = await run(both, success(both), overrides);
    expect(result).toBeUndefined();
    expect(calls).toEqual([]);
    expect(asked()).toBe(0);
  });

  test("never throw for hostile input", async () => {
    let sent = 0;
    const valid = {
      prNumber,
      topic: both,
      policyEtag: original,
      accessToken: Redacted.make(token),
      request: async () => {
        sent += 1;
        return json(200, granted(both));
      },
      authorize: async () => true,
    };
    const hostile = new Proxy(valid, {
      get: () => {
        throw new Error("hostile");
      },
    });
    expect(await revokePreviewQueueGrants(hostile)).toBeUndefined();
    expect(sent).toBe(0);
  });
});

describe("refuse a policy that is not exactly the topic's producers", () => {
  const cases: ReadonlyArray<readonly [string, PreviewQueueTopic, Answer]> = [
    ["a missing policy", both, json(404, { error: { code: 404 } })],
    ["a conflict", both, json(409, { error: { code: 409 } })],
    ["a denied read", both, json(403, { error: { code: 403 } })],
    ["a server error", both, text(500, "")],
    ["a redirect", both, new Response(null, { status: 302 })],
    [
      "a moved etag",
      both,
      json(200, policy([binding(membersOf(both))], { etag: "BAUG" })),
    ],
    [
      "an already empty policy",
      both,
      json(200, { version: 1, etag: original }),
    ],
    ["an empty bindings list", both, json(200, policy([]))],
    [
      "only the api on a two-producer queue",
      both,
      json(200, policy([binding([memberOf("api")])])),
    ],
    [
      "only the worker on a two-producer queue",
      both,
      json(200, policy([binding([memberOf("worker")])])),
    ],
    [
      "the api on a worker-only queue",
      workerOnly,
      json(200, policy([binding([memberOf("worker"), memberOf("api")])])),
    ],
    [
      "the worker on an api-only queue",
      apiOnly,
      json(200, policy([binding([memberOf("api"), memberOf("worker")])])),
    ],
    [
      "the api instead of the worker",
      workerOnly,
      json(200, policy([binding([memberOf("api")])])),
    ],
    [
      "the worker instead of the api",
      apiOnly,
      json(200, policy([binding([memberOf("worker")])])),
    ],
    [
      "a duplicated member",
      apiOnly,
      json(200, policy([binding([memberOf("api"), memberOf("api")])])),
    ],
    [
      "a duplicated producer in place of the other",
      both,
      json(200, policy([binding([memberOf("api"), memberOf("api")])])),
    ],
    [
      "a duplicated binding",
      apiOnly,
      json(
        200,
        policy([binding([memberOf("api")]), binding([memberOf("api")])])
      ),
    ],
    [
      "another role",
      apiOnly,
      json(
        200,
        policy([
          binding([memberOf("api")]),
          { role: "roles/cloudtasks.viewer", members: [memberOf("api")] },
        ])
      ),
    ],
    [
      "the producers under another role",
      apiOnly,
      json(
        200,
        policy([{ role: "roles/cloudtasks.admin", members: [memberOf("api")] }])
      ),
    ],
    [
      "a public member",
      apiOnly,
      json(200, policy([binding([memberOf("api"), "allUsers"])])),
    ],
    [
      "an authenticated-users member",
      apiOnly,
      json(200, policy([binding([memberOf("api"), "allAuthenticatedUsers"])])),
    ],
    [
      "a sibling PR's producer as well",
      apiOnly,
      json(
        200,
        policy([binding([memberOf("api"), memberOf("api", siblingResources)])])
      ),
    ],
    [
      "a sibling PR's exact producers",
      both,
      json(200, policy([binding(membersOf(both, siblingResources))])),
    ],
    [
      "a tasks invoker member",
      apiOnly,
      json(
        200,
        policy([
          binding([
            memberOf("api"),
            `serviceAccount:${resources.service_accounts["tasks-invoker"]}`,
          ]),
        ])
      ),
    ],
    [
      "a deleted producer",
      apiOnly,
      json(
        200,
        policy([
          binding([`deleted:${memberOf("api")}?uid=123456789012345678901`]),
        ])
      ),
    ],
    [
      "a condition",
      apiOnly,
      json(
        200,
        policy([
          binding([memberOf("api")], {
            condition: { title: "t", expression: "true" },
          }),
        ])
      ),
    ],
    [
      "version 3",
      apiOnly,
      json(200, policy([binding([memberOf("api")])], { version: 3 })),
    ],
    [
      "audit configs",
      apiOnly,
      json(
        200,
        policy([binding([memberOf("api")])], {
          auditConfigs: [{ service: "allServices" }],
        })
      ),
    ],
    [
      "an unknown key",
      apiOnly,
      json(200, policy([binding([memberOf("api")])], { kind: "policy" })),
    ],
    ["malformed JSON", apiOnly, text(200, "{")],
    ["a JSON array", apiOnly, json(200, [])],
    [
      "a non-canonical etag",
      apiOnly,
      json(200, policy([binding([memberOf("api")])], { etag: "AQI=" })),
    ],
    [
      "an oversized body",
      apiOnly,
      json(
        200,
        policy([binding([memberOf("api")])], { padding: "x".repeat(70_000) })
      ),
    ],
    [
      "a transport failure",
      apiOnly,
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ];
  test.each(cases)(
    "refuse %s without asking or writing",
    async (_, topic, answer) => {
      const { result, calls, asked } = await run(topic, [answer]);
      expect(result).toBeUndefined();
      expect(asked()).toBe(0);
      expect(calls.map((call) => call.url)).toEqual([getUrl(topic)]);
    }
  );

  test("refuse a request answer that is not a response", async () => {
    let sent = 0;
    const { result, asked } = await run(apiOnly, [], {
      request: async () => {
        sent += 1;
        return { status: 200, text: async () => "{}" };
      },
    });
    expect(result).toBeUndefined();
    expect(sent).toBe(1);
    expect(asked()).toBe(0);
  });

  test("refuse another etag than the caller verified", async () => {
    const { result, calls, asked } = await run(both, success(both), {
      policyEtag: "BAUG",
    });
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
    const { result, calls } = await run(both, success(both), {
      authorize: () => {
        asked += 1;
        return authorize();
      },
    });
    expect(result).toBeUndefined();
    expect(asked).toBe(1);
    expect(calls.map((call) => call.url)).toEqual([getUrl(both)]);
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
      "remaining bindings",
      json(200, { ...emptied, bindings: [{ role, members: membersOf(both) }] }),
    ],
    [
      "a new binding",
      json(200, {
        ...emptied,
        bindings: [{ role: "roles/viewer", members: ["allUsers"] }],
      }),
    ],
    ["version 3", json(200, { version: 3, etag: next })],
    ["an unknown key", json(200, { ...emptied, kind: "policy" })],
    ["malformed JSON", text(200, "")],
    ["an oversized body", json(200, { ...emptied, pad: "x".repeat(70_000) })],
    [
      "a lost answer",
      () => {
        throw new TypeError("socket hang up");
      },
    ],
  ];
  test.each(cases)("refuse %s without retry or readback", async (_, answer) => {
    const { result, calls, asked } = await run(both, [
      json(200, granted(both)),
      answer,
      json(200, emptied),
    ]);
    expect(result).toBeUndefined();
    expect(asked()).toBe(1);
    expect(calls.map((call) => call.url)).toEqual([getUrl(both), setUrl(both)]);
  });
});

describe("require a matching independent readback", () => {
  const cases: ReadonlyArray<[string, Answer]> = [
    ["another etag", json(200, { version: 1, etag: "BAUG" })],
    ["the original etag", json(200, granted(both))],
    [
      "restored producers",
      json(200, { ...emptied, bindings: [{ role, members: membersOf(both) }] }),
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
  test.each(cases)("refuse %s", async (_, answer) => {
    const { result, calls } = await run(both, [
      json(200, granted(both)),
      json(200, emptied),
      answer,
    ]);
    expect(result).toBeUndefined();
    expect(calls.map((call) => call.url)).toEqual([
      getUrl(both),
      setUrl(both),
      getUrl(both),
    ]);
  });
});

describe("isolate sibling queues", () => {
  test("touch only this PR's queue of the requested topic", async () => {
    for (const topic of previewQueueTopics) {
      const { calls } = await run(topic, success(topic));
      for (const call of calls) {
        expect([getUrl(topic), setUrl(topic)]).toContain(call.url);
        expect(call.url).not.toContain(siblingResources.queues[topic]);
      }
    }
    expect(resources.queues).not.toEqual(siblingResources.queues);
  });

  test("refuse a second invocation on a queue in flight", async () => {
    let release: (allowed: boolean) => void = () => undefined;
    const first = run(both, success(both), {
      authorize: () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    });
    await Bun.sleep(10);
    const second = await run(both, success(both));
    expect(second.result).toBeUndefined();
    expect(second.calls).toEqual([]);

    const otherQueue = await run(apiOnly, success(apiOnly));
    expect(otherQueue.result).toBe(next);
    const otherPr = await run(
      both,
      [
        json(200, {
          ...granted(both),
          bindings: [{ role, members: membersOf(both, siblingResources) }],
        }),
        json(200, emptied),
        json(200, emptied),
      ],
      { prNumber: sibling }
    );
    expect(otherPr.result).toBe(next);
    expect(otherPr.calls[0]?.url).toBe(getUrl(both, sibling));

    release(true);
    expect((await first).result).toBe(next);
    expect((await run(both, success(both))).result).toBe(next);
  });
});
