import { describe, expect, test } from "bun:test";
import type * as IAM from "@alchemy.run/gcp/IAM";
import {
  previewEnvironmentResources,
  previewQueueEnqueuerLogicalId,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import { runOnRealClock } from "../real-clock.test-utils";
import type { PreviewQueueTopic } from "./preview-environment-queues";
import {
  etagOf,
  type PolicyBody,
  reconcileGrants,
  withMemberProvider,
} from "./preview-foundation-policy.test-utils";
import {
  type PreviewPublishingEvidence,
  type PreviewPublishingRequest,
  previewPublishingProvider,
} from "./preview-publishing-provider";

runOnRealClock();

const prNumber = 1878;
// The token the installed provider's test environment sends.
const token = "synthetic-access-token";
const location = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const host = "https://cloudtasks.googleapis.com/v2";
const readBody = '{"options":{"requestedPolicyVersion":3}}';
const role = "roles/cloudtasks.enqueuer";

const resourcesOf = (pr: number) =>
  previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber: pr,
  });
const resources = resourcesOf(prNumber);
const memberOf = (enqueuer: "api" | "worker") =>
  `serviceAccount:${resources.service_accounts[enqueuer]}`;
const queueName = (topic: PreviewQueueTopic, pr = prNumber) =>
  `${location}/queues/${resourcesOf(pr).queues[topic]}`;

/** A distinct pinned foundation etag for each queue. */
const pinned = Record.map(previewQueueLogicalIds, (_, topic) =>
  etagOf(`foundation-${topic}`)
);

interface Grant {
  readonly id: string;
  readonly topic: PreviewQueueTopic;
  readonly enqueuer: "api" | "worker";
  readonly props: IAM.MemberProps;
}

const grantOf = (
  topic: PreviewQueueTopic,
  enqueuer: "api" | "worker",
  pr = prNumber
): Grant => ({
  id: previewQueueEnqueuerLogicalId(previewQueueLogicalIds[topic], enqueuer),
  topic,
  enqueuer,
  props: {
    kind: "cloudtasks.queue",
    name: queueName(topic, pr),
    role,
    member: `serviceAccount:${resourcesOf(pr).service_accounts[enqueuer]}`,
  },
});

/** The canonical grants, in topic and producer order. */
const canonical = previewQueueTopics.flatMap((topic) =>
  previewQueueEnqueuers[topic].map((enqueuer) => grantOf(topic, enqueuer))
);

type Call = {
  readonly topic: PreviewQueueTopic;
  readonly kind: "get" | "set";
  readonly index: number;
};
type Answer = { readonly status: number; readonly text: string };

/**
 * Synthetic Cloud Tasks IAM for this PR's queues: each starts empty at its
 * pinned etag, every set under the current etag moves it to a new etag, a
 * stale one conflicts, and `answer` may replace any response.
 */
const syntheticGoogle = (
  options: {
    readonly initial?: { readonly [T in PreviewQueueTopic]?: PolicyBody };
    readonly answer?: (
      call: Call,
      normal: PolicyBody
    ) => PolicyBody | Answer | undefined;
  } = {}
) => {
  const policies: { [T in PreviewQueueTopic]: PolicyBody } = Record.map(
    pinned,
    (etag, topic): PolicyBody =>
      options.initial?.[topic] ?? { version: 1, etag }
  );
  const log: Array<{ method: string; url: string; body: string }> = [];
  const counts = new Map<string, number>();
  let writes = 0;
  const request = async (url: string, init: RequestInit) => {
    const body = await new Request(url, init).text();
    log.push({ method: String(init.method), url, body });
    const topic = previewQueueTopics.find((t) =>
      url.startsWith(`${host}/${queueName(t)}:`)
    );
    const kind = url.endsWith(":setIamPolicy") ? "set" : "get";
    if (!topic) return Response.json({}, { status: 404 });
    const key = `${topic} ${kind}`;
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    let normal = policies[topic];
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
        etag: etagOf(`write-${writes}`),
        bindings: sent.bindings ?? [],
      };
    }
    const answer = options.answer?.({ topic, kind, index }, normal);
    if (answer !== undefined && "status" in answer)
      return new Response(answer.text, { status: answer.status });
    const sent = answer ?? normal;
    if (kind === "set") policies[topic] = sent;
    return Response.json(sent);
  };
  /** The live policies as the parent samples them, in evidence form. */
  const sample = (): PreviewPublishingEvidence =>
    Record.map(policies, (policy, topic) => {
      const members = new Set(
        policy.bindings?.find((b) => b.role === role)?.members
      );
      return {
        etag: String(policy.etag),
        enqueuers: previewQueueEnqueuers[topic].filter((e) =>
          members.has(memberOf(e))
        ),
      };
    });
  return { request, log, sample, policies };
};

const setup = (
  options: Parameters<typeof syntheticGoogle>[0] & {
    readonly allowed?: (id: string) => boolean;
    readonly input?: Partial<PreviewPublishingRequest>;
  } = {}
) => {
  const google = syntheticGoogle(options);
  const asked: Array<{
    readonly id: string;
    readonly evidence: PreviewPublishingEvidence;
    readonly live: PreviewPublishingEvidence;
  }> = [];
  const provider = previewPublishingProvider({
    prNumber,
    accessToken: Redacted.make(token),
    request: google.request,
    queuePolicies: pinned,
    authorize: async (id, evidence) => {
      asked.push({ id, evidence, live: google.sample() });
      return options.allowed?.(id) ?? true;
    },
    ...options.input,
  });
  if (!provider) throw new Error("expected a provider");
  const reconcile = (grants: ReadonlyArray<Grant>) =>
    reconcileGrants(
      provider.fetch,
      grants.map((g) => [g.id, g.props] as const)
    ).then(Exit.isSuccess);
  return { google, asked, provider, reconcile };
};

const isDeeplyFrozen = (evidence: PreviewPublishingEvidence) =>
  Object.isFrozen(evidence) &&
  Object.values(evidence).every(
    (queue) => Object.isFrozen(queue) && Object.isFrozen(queue.enqueuers)
  );

const finalEtags = (google: ReturnType<typeof syntheticGoogle>) =>
  Record.map(google.policies, (policy) => String(policy.etag));

describe("previewPublishingProvider", () => {
  test("derives eight canonical grants, API alone on cleanup and worker alone on email", () => {
    expect(canonical.map((g) => `${g.topic} ${g.enqueuer}`)).toEqual([
      "workspace-cache-invalidation api",
      "workspace-cache-invalidation worker",
      "workspace-email-automation-unit worker",
      "workspace-paid-fulfillment api",
      "workspace-paid-fulfillment worker",
      "workspace-late-payment-recovery api",
      "workspace-late-payment-recovery worker",
      "workspace-reservation-hold-cleanup api",
    ]);
  });

  test.each<[string, ReadonlyArray<Grant>]>([
    ["canonical", canonical],
    ["reversed", [...canonical].reverse()],
    [
      "worker before api, queues interleaved",
      [5, 0, 7, 4, 2, 6, 3, 1].flatMap((i) => canonical[i] ?? []),
    ],
  ])(
    "grants every enqueuer in %s order with the installed provider's exact requests",
    async (_, order) => {
      const { google, asked, provider, reconcile } = setup();
      expect(await reconcile(order)).toBe(true);

      // Each reconcile reads, writes one member under the read etag, and
      // reads back: nothing else goes to Google.
      expect(google.log).toHaveLength(order.length * 3);
      for (const [index, grant] of order.entries()) {
        const base = `${host}/${queueName(grant.topic)}`;
        const [read, write, back] = google.log.slice(index * 3, index * 3 + 3);
        expect(read).toEqual({
          method: "POST",
          url: `${base}:getIamPolicy`,
          body: readBody,
        });
        expect(back).toEqual(read);
        expect(write?.method).toBe("POST");
        expect(write?.url).toBe(`${base}:setIamPolicy`);
        const sent = JSON.parse(write?.body ?? "").policy;
        expect(sent.bindings).toHaveLength(1);
        expect(sent.bindings[0].role).toBe(role);
        expect(sent.bindings[0].members.at(-1)).toBe(memberOf(grant.enqueuer));
      }

      // Each permission sees the whole live state right before its write.
      expect(asked.map((a) => a.id)).toEqual(order.map((g) => g.id));
      for (const { evidence, live } of asked) {
        expect(evidence).toEqual(live);
        expect(Object.keys(evidence)).toEqual([...previewQueueTopics]);
        expect(isDeeplyFrozen(evidence)).toBe(true);
      }
      expect(asked[0]?.evidence).toEqual(
        Record.map(pinned, (etag) => ({ etag, enqueuers: [] }))
      );

      const confirmed = provider.confirmed();
      expect(confirmed).toEqual(finalEtags(google));
      expect(Object.isFrozen(confirmed)).toBe(true);
      expect(Object.values(confirmed ?? {})).not.toContain(
        pinned["workspace-cache-invalidation"]
      );
    }
  );

  test("lists enqueuers in canonical producer order whatever the write order", async () => {
    const worker = grantOf("workspace-paid-fulfillment", "worker");
    const api = grantOf("workspace-paid-fulfillment", "api");
    const { asked, reconcile } = setup();
    expect(
      await reconcile([
        worker,
        api,
        ...canonical.filter((g) => g !== worker && g !== api),
      ])
    ).toBe(true);
    expect(asked[2]?.evidence["workspace-paid-fulfillment"].enqueuers).toEqual([
      "api",
      "worker",
    ]);
  });

  test("lets the provider read a queue grant before and after its write", async () => {
    const { google, provider, reconcile } = setup();
    const [first] = canonical;
    if (!first) throw new Error("expected a grant");
    const read = () =>
      withMemberProvider(provider.fetch, ({ read }) =>
        read
          ? read({
              id: first.id,
              fqn: first.id,
              instanceId: "instance",
              olds: first.props,
              output: undefined,
            })
          : Effect.die("The installed provider reads")
      ).then((exit) => (Exit.isSuccess(exit) ? exit.value : exit));
    expect(await read()).toBeUndefined();
    expect(await reconcile(canonical)).toBe(true);
    expect(await read()).toEqual(first.props);
    expect(google.log.every((entry) => entry.method === "POST")).toBe(true);
    expect(provider.confirmed()).toEqual(finalEtags(google));
  });

  test("confirms nothing before every grant has read back", async () => {
    const { provider, reconcile } = setup();
    expect(await reconcile(canonical.slice(0, -1))).toBe(true);
    expect(provider.confirmed()).toBeUndefined();
  });

  const refusals: Array<
    [string, Parameters<typeof setup>[0], ReadonlyArray<Grant>, number]
  > = [
    [
      "a first read that is not empty",
      {
        initial: {
          "workspace-cache-invalidation": {
            etag: pinned["workspace-cache-invalidation"],
            bindings: [{ role, members: [memberOf("worker")] }],
          },
        },
      },
      canonical,
      1,
    ],
    [
      "a first read at another etag",
      {
        initial: { "workspace-cache-invalidation": { etag: etagOf("other") } },
      },
      canonical,
      1,
    ],
    [
      "a write answered at a stale etag",
      {
        answer: (call, normal) =>
          call.kind === "set"
            ? { ...normal, etag: pinned["workspace-cache-invalidation"] }
            : undefined,
      },
      canonical,
      2,
    ],
    [
      "a readback with a sibling member",
      {
        answer: (call, normal) =>
          call.kind === "get" && call.index === 1
            ? {
                ...normal,
                bindings: [
                  { role, members: [memberOf("api"), memberOf("worker")] },
                ],
              }
            : undefined,
      },
      canonical,
      3,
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
                    role,
                    members: [memberOf("api")],
                    condition: { expression: "true" },
                  },
                ],
              }
            : undefined,
      },
      canonical,
      3,
    ],
    [
      "a conflicting write, without a retry",
      {
        answer: (call) =>
          call.kind === "set" ? { status: 409, text: "{}" } : undefined,
      },
      canonical,
      2,
    ],
    [
      "a failed read, without a retry",
      {
        answer: (call) =>
          call.kind === "get" ? { status: 503, text: "{}" } : undefined,
      },
      canonical,
      1,
    ],
    ["a refused permission", { allowed: () => false }, canonical, 1],
    [
      "a grant to the wrong producer",
      {},
      [grantOf("workspace-reservation-hold-cleanup", "worker")],
      1,
    ],
    [
      "a sibling PR's queue",
      {},
      [grantOf("workspace-cache-invalidation", "api", prNumber + 1)],
      0,
    ],
  ];

  test.each(refusals)(
    "refuses %s and stops",
    async (_, options, order, sent) => {
      const { google, provider, reconcile } = setup(options);
      expect(await reconcile(order)).toBe(false);
      expect(google.log).toHaveLength(sent);
      expect(provider.confirmed()).toBeUndefined();
      // Closed: nothing more reaches Google, not even a valid read.
      expect(await reconcile(canonical)).toBe(false);
      expect(google.log).toHaveLength(sent);
    }
  );

  test("gives no evidence, so no write, while another queue's write awaits readback", async () => {
    const { google, asked, provider } = setup();
    // Two different queues.
    const [first, , second] = canonical;
    if (!first || !second || first.topic === second.topic)
      throw new Error("expected grants on two queues");
    const send = (grant: Grant, kind: "get" | "set", body: string) =>
      provider.fetch(`${host}/${queueName(grant.topic)}:${kind}IamPolicy`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body,
      });
    expect((await send(first, "get", readBody)).status).toBe(200);
    // The second queue's foundation state is still the pinned empty policy.
    expect((await send(second, "get", readBody)).status).toBe(200);
    const written = await send(
      first,
      "set",
      JSON.stringify({
        policy: {
          version: 1,
          etag: pinned[first.topic],
          bindings: [{ role, members: [memberOf(first.enqueuer)] }],
        },
      })
    );
    expect(written.status).toBe(200);
    await expect(
      send(
        second,
        "set",
        JSON.stringify({
          policy: {
            version: 1,
            etag: pinned[second.topic],
            bindings: [{ role, members: [memberOf(second.enqueuer)] }],
          },
        })
      )
    ).rejects.toBeDefined();
    expect(asked).toHaveLength(1);
    expect(google.log).toHaveLength(3);
  });

  test("refuses a duplicate write and anything but policy requests", async () => {
    const { google, provider, reconcile } = setup();
    const [first] = canonical;
    if (!first) throw new Error("expected a grant");
    expect(await reconcile([first])).toBe(true);
    const etag = String(google.policies[first.topic].etag);
    await expect(
      provider.fetch(`${host}/${queueName(first.topic)}:setIamPolicy`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          policy: {
            version: 1,
            etag,
            bindings: [{ role, members: [memberOf(first.enqueuer)] }],
          },
        }),
      })
    ).rejects.toBeDefined();
    const fresh = setup();
    await expect(
      fresh.provider.fetch(`${host}/${queueName(first.topic)}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).rejects.toBeDefined();
    expect(google.log).toHaveLength(3);
    expect(fresh.google.log).toHaveLength(0);
  });

  test("snapshots the foundation etags", async () => {
    const policies = { ...pinned };
    const { google, provider, reconcile } = setup({
      input: { queuePolicies: policies },
    });
    policies["workspace-cache-invalidation"] = etagOf("changed");
    expect(await reconcile(canonical)).toBe(true);
    expect(provider.confirmed()).toEqual(finalEtags(google));
  });

  test.each<[string, Partial<PreviewPublishingRequest>]>([
    [
      "a missing topic",
      {
        queuePolicies: JSON.parse(
          JSON.stringify({ ...pinned, "workspace-paid-fulfillment": undefined })
        ),
      },
    ],
    [
      "an extra topic",
      {
        queuePolicies: JSON.parse(
          JSON.stringify({ ...pinned, extra: etagOf("x") })
        ),
      },
    ],
    [
      "a noncanonical etag",
      { queuePolicies: { ...pinned, "workspace-paid-fulfillment": "AQI" } },
    ],
    [
      "a non-plain map",
      { queuePolicies: Object.assign(Object.create({ inherited: 1 }), pinned) },
    ],
    ["no map", { queuePolicies: JSON.parse("null") }],
    ["a non-function permission", { authorize: JSON.parse('"yes"') }],
    ["an invalid PR", { prNumber: 0 }],
    ["a plain access token", { accessToken: JSON.parse(`"${token}"`) }],
  ])("refuses to start with %s", (_, input) => {
    expect(
      previewPublishingProvider({
        prNumber,
        accessToken: Redacted.make(token),
        request: async () => Response.json({}),
        queuePolicies: pinned,
        authorize: async () => true,
        ...input,
      })
    ).toBeUndefined();
  });
});

test("the publishing plan must have seen every queue empty at its pinned etag before apply", async () => {
  const { provider, reconcile } = setup();
  expect(provider.planned()).toBe(false);
  for (const [index, topic] of previewQueueTopics.entries()) {
    await provider.fetch(`${host}/${queueName(topic)}:getIamPolicy`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: readBody,
    });
    expect(provider.planned()).toBe(index === previewQueueTopics.length - 1);
  }
  expect(await reconcile(canonical.slice(0, 1))).toBe(true);
  expect(provider.planned()).toBe(false);
});
