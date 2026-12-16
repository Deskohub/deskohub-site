import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewQueueEnqueuers,
  previewQueueLogicalIds,
  previewQueueTopics,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readQueueGrantState } from "./queue-grant-state.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const stack = "DeskohubWorkspacePreviewEnvironment";
const parent = "projects/deskohub-workspace-sandbox/locations/europe-west1";
const now = () => 1_000_000;

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });

// Spelled out as the per-PR stack declares them, independent of the helper.
const grantLogicalId = (topic, enqueuer) =>
  `${previewQueueLogicalIds[topic]}Enqueuer${enqueuer === "api" ? "Api" : "Worker"}`;
const keyOf = (desired, logicalId) => `${stack}/${desired.environment_id}/${logicalId}.json`;
const grantKey = (desired, topic, enqueuer) => keyOf(desired, grantLogicalId(topic, enqueuer));
const leaseKey = (desired) => keyOf(desired, "__lease__");

const grantFor = (desired, topic, enqueuer) => ({
  kind: "cloudtasks.queue",
  name: `${parent}/queues/${desired.resources.queues[topic]}`,
  role: "roles/cloudtasks.enqueuer",
  member: `serviceAccount:${desired.resources.service_accounts[enqueuer]}`,
});

/** The Alchemy row the per-PR stack writes for one enqueue grant. */
const rowFor = (desired, topic, enqueuer) => ({
  kind: "resource",
  resourceType: "GCP.IAM.Member",
  fqn: grantLogicalId(topic, enqueuer),
  logicalId: grantLogicalId(topic, enqueuer),
  instanceId: "stub-instance",
  providerVersion: 1,
  status: "created",
  downstream: [],
  bindings: [],
  props: grantFor(desired, topic, enqueuer),
  attr: grantFor(desired, topic, enqueuer),
});

const presentQueue = (enqueuers) => ({
  state: "present",
  value: { pending: false, enqueuers, policy_etag: "BwU=", state_generation: "7" },
});
const sampleOf = (states) =>
  Object.fromEntries(
    previewQueueTopics.map((topic) => {
      const state = states[topic] ?? "publishing";
      if (state === "missing") return [topic, { state: "absent" }];
      return [topic, presentQueue(state === "publishing" ? "present" : "absent")];
    })
  );

/** Sandbox state by exact key, with a request log. */
const sandbox = () => {
  const objects = new Map();
  const calls = [];
  const hooks = [];
  let generation = 100;
  const putObject = (key, body) => objects.set(key, { generation: String(++generation), body });
  const deployGrants = (desired, topics = previewQueueTopics) => {
    for (const topic of topics) {
      for (const enqueuer of previewQueueEnqueuers[topic]) {
        putObject(grantKey(desired, topic, enqueuer), rowFor(desired, topic, enqueuer));
      }
    }
  };
  const handle = (url, options) => {
    if ((options.method ?? "GET") !== "GET" || options.body !== undefined) {
      return Response.json({}, { status: 405 });
    }
    if (url.origin !== "https://storage.googleapis.com") return Response.json({}, { status: 400 });
    const listing = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    const media = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
    if ((listing ?? media)?.[1] !== bucket) {
      return Response.json({ error: { code: 404, message: "No bucket" } }, { status: 404 });
    }
    if (listing) {
      const prefix = url.searchParams.get("prefix");
      const items = [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([name, { generation }]) => ({ name, generation }));
      return Response.json(items.length ? { items } : {});
    }
    const object = objects.get(decodeURIComponent(media[2]));
    if (!object || object.generation !== url.searchParams.get("generation")) {
      return Response.json({ error: { code: 404, message: "No such object" } }, { status: 404 });
    }
    return Response.json(structuredClone(object.body));
  };
  const request = async (input, options = {}) => {
    calls.push({ url: String(input), options });
    // Yield so concurrent calls overlap and hooks can move the state.
    await new Promise((resolve) => setTimeout(resolve, 1));
    const url = new URL(input);
    const response = handle(url, options);
    for (const hook of hooks) hook(url, options);
    return response;
  };
  return { objects, calls, hooks, putObject, deployGrants, request };
};

const read = (world, desired, queues, extra = {}) =>
  readQueueGrantState({ desired, accessToken, request: world.request, queues, now, ...extra });

const deployed = (pr = 17) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  world.deployGrants(desired);
  return { world, desired };
};

const generationOf = (world, key) => world.objects.get(key).generation;
const expectedAll = (world, desired) =>
  Object.fromEntries(
    previewQueueTopics.map((topic) => [
      topic,
      Object.fromEntries(
        previewQueueEnqueuers[topic].map((enqueuer) => [
          enqueuer,
          generationOf(world, grantKey(desired, topic, enqueuer)),
        ])
      ),
    ])
  );

const topic = "workspace-cache-invalidation";

describe("readQueueGrantState", () => {
  test("maps every topic's enqueuers to their settled grant rows' generations", async () => {
    const { world, desired } = deployed();
    const result = await read(world, desired, sampleOf({}));
    assert.deepEqual(result, expectedAll(world, desired));
    assert.deepEqual(Object.keys(result), [...previewQueueTopics]);
    for (const value of Object.values(result)) {
      assert.equal(Object.getPrototypeOf(value), Object.prototype);
    }
    assert.deepEqual(result["workspace-email-automation-unit"], {
      worker: generationOf(world, grantKey(desired, "workspace-email-automation-unit", "worker")),
    });
    assert.deepEqual(result["workspace-reservation-hold-cleanup"], {
      api: generationOf(world, grantKey(desired, "workspace-reservation-hold-cleanup", "api")),
    });
  });

  for (const [restricted, forbidden] of [
    ["workspace-reservation-hold-cleanup", "worker"],
    ["workspace-email-automation-unit", "api"],
  ]) {
    for (const phase of ["publishing", "drained", "missing"]) {
      test(`refuses an unexpected ${forbidden} grant on ${restricted} when ${phase} without opening the row`, async () => {
        const { world, desired } = deployed();
        if (phase !== "publishing") {
          for (const role of previewQueueEnqueuers[restricted]) world.objects.delete(grantKey(desired, restricted, role));
        }
        const key = grantKey(desired, restricted, forbidden);
        world.putObject(key, rowFor(desired, restricted, forbidden));
        assert.equal(await read(world, desired, sampleOf({ [restricted]: phase })), undefined);
        assert.ok(!world.calls.some(({ url }) => decodeURIComponent(new URL(url).pathname).endsWith(key)));
      });
    }

    test(`refuses a new grant to ${forbidden} during the ${restricted} check`, async () => {
      const { world, desired } = deployed();
      const key = grantKey(desired, restricted, forbidden);
      let listings = 0;
      world.hooks.push((url) => {
        if (url.searchParams.get("prefix") === key && ++listings === 1) {
          world.putObject(key, rowFor(desired, restricted, forbidden));
        }
      });
      assert.equal(await read(world, desired, sampleOf({})), undefined);
      assert.equal(listings, 2);
    });
  }

  test("reports {} for missing queues and empty policies whose rows are all missing", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    const drained = ["workspace-paid-fulfillment", "workspace-late-payment-recovery"];
    world.deployGrants(
      desired,
      previewQueueTopics.filter((t) => t !== topic && !drained.includes(t))
    );
    const result = await read(
      world,
      desired,
      sampleOf({ [topic]: "missing", [drained[0]]: "drained", [drained[1]]: "drained" })
    );
    assert.deepEqual(result[topic], {});
    assert.deepEqual(result[drained[0]], {});
    assert.deepEqual(result[drained[1]], {});
    assert.deepEqual(Object.keys(result["workspace-email-automation-unit"]), ["worker"]);
  });

  test("reports {} for every topic of an empty stage", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    const allMissing = Object.fromEntries(previewQueueTopics.map((t) => [t, "missing"]));
    assert.deepEqual(
      await read(world, desired, sampleOf(allMissing)),
      Object.fromEntries(previewQueueTopics.map((t) => [t, {}]))
    );
  });

  test("reads only the state bucket, by GET, for its own stage's keys", async () => {
    const { world, desired } = deployed();
    assert.notEqual(await read(world, desired, sampleOf({})), undefined);
    const prefix = `${stack}/${desired.environment_id}/`;
    for (const { url, options } of world.calls) {
      const parsed = new URL(url);
      assert.equal(parsed.origin, "https://storage.googleapis.com");
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(options.body, undefined);
      const key = parsed.searchParams.get("prefix") ?? decodeURIComponent(parsed.pathname.split("/o/")[1]);
      assert.ok(key.startsWith(prefix), key);
    }
  });

  test("lists every grant key again, missing ones included, and checks the lease on both sides", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    world.deployGrants(desired, previewQueueTopics.filter((t) => t !== topic));
    assert.notEqual(await read(world, desired, sampleOf({ [topic]: "missing" })), undefined);
    const listings = world.calls
      .map(({ url }) => new URL(url))
      .filter((url) => url.pathname.endsWith("/o"))
      .map((url) => url.searchParams.get("prefix"));
    for (const enqueuer of previewQueueEnqueuers[topic]) {
      assert.equal(listings.filter((key) => key === grantKey(desired, topic, enqueuer)).length, 2);
    }
    assert.equal(listings[0], leaseKey(desired));
    assert.equal(listings.at(-1), leaseKey(desired));
  });

  test("keeps one environment's state isolated from another's", async () => {
    const { world, desired } = deployed(17);
    const other = desiredFor(18);
    world.deployGrants(other);
    assert.deepEqual(await read(world, desired, sampleOf({})), expectedAll(world, desired));

    // Another environment's row copied under this stage's key is foreign.
    const copied = sandbox();
    copied.deployGrants(desired);
    copied.putObject(grantKey(desired, topic, "api"), rowFor(other, topic, "api"));
    assert.equal(await read(copied, desired, sampleOf({})), undefined);

    // A grant row under another stage does not stand in for a missing one.
    const missing = sandbox();
    missing.deployGrants(desired, previewQueueTopics.filter((t) => t !== topic));
    missing.deployGrants(other);
    assert.deepEqual((await read(missing, desired, sampleOf({ [topic]: "missing" })))[topic], {});
    assert.equal(await read(missing, desired, sampleOf({})), undefined);
  });

  describe("drift between the sample and the state", () => {
    test("a present policy without every enqueuer's row", async () => {
      const { world, desired } = deployed();
      world.objects.delete(grantKey(desired, topic, "worker"));
      assert.equal(await read(world, desired, sampleOf({})), undefined);
    });

    test("a missing queue or empty policy with any enqueuer's row left", async () => {
      for (const state of ["missing", "drained"]) {
        const world = sandbox();
        const desired = desiredFor(17);
        world.deployGrants(desired, previewQueueTopics.filter((t) => t !== topic));
        world.putObject(grantKey(desired, topic, "api"), rowFor(desired, topic, "api"));
        assert.equal(await read(world, desired, sampleOf({ [topic]: state })), undefined, state);
      }
    });
  });

  describe("grant rows that are not exactly the canonical grant", () => {
    const cases = {
      "unsettled": (row) => ({ ...row, status: "updating" }),
      "unknown status": (row) => ({ ...row, status: "pending" }),
      "adopting": (row) => ({ ...row, adopting: true }),
      "adoption blocked": (row) => ({ ...row, adoptionBlocked: true }),
      "another resource type": (row) => ({ ...row, resourceType: "GCP.IAM.Policy" }),
      "a nested FQN": (row) => ({ ...row, fqn: `Parent/${row.logicalId}` }),
      "a namespace": (row) => ({ ...row, namespace: "Parent" }),
      "another logical ID": (row) => ({ ...row, logicalId: `${row.logicalId}X` }),
      "bindings": (row) => ({ ...row, bindings: [{ sid: "x" }] }),
      "a data row": (row) => ({ ...row, kind: "data" }),
      "props with an extra key": (row) => ({ ...row, props: { ...row.props, condition: {} } }),
      "props missing a key": (row) => {
        const { member: _, ...props } = row.props;
        return { ...row, props };
      },
      "attr with an extra key": (row) => ({ ...row, attr: { ...row.attr, etag: "BwU=" } }),
      "another kind": (row) => ({ ...row, props: { ...row.props, kind: "run.service" } }),
      "another queue in props": (row) => ({
        ...row,
        props: { ...row.props, name: `${parent}/queues/other` },
      }),
      "another queue in attr": (row) => ({
        ...row,
        attr: { ...row.attr, name: `${parent}/queues/other` },
      }),
      "another role": (row) => ({
        ...row,
        attr: { ...row.attr, role: "roles/cloudtasks.admin" },
      }),
      "the other runtime": (row) => ({
        ...row,
        props: { ...row.props, member: row.props.member.replace("-api@", "-worker@") },
        attr: { ...row.attr, member: row.attr.member.replace("-api@", "-worker@") },
      }),
      "a bare email member": (row) => ({
        ...row,
        props: { ...row.props, member: row.props.member.slice("serviceAccount:".length) },
      }),
      "not an object": () => ["grant"],
    };
    for (const [name, change] of Object.entries(cases)) {
      test(name, async () => {
        const { world, desired } = deployed();
        const key = grantKey(desired, topic, "api");
        world.putObject(key, change(world.objects.get(key).body));
        assert.equal(await read(world, desired, sampleOf({})), undefined);
      });
    }
  });

  describe("samples that are not complete and known", () => {
    const cases = {
      "missing": () => undefined,
      "an array": () => [],
      "a missing topic": (sample) => {
        delete sample[topic];
        return sample;
      },
      "an extra topic": (sample) => ({ ...sample, "workspace-other": { state: "absent" } }),
      "an unknown topic": (sample) => ({ ...sample, [topic]: { state: "unknown", reason: "x" } }),
      "a refused topic": (sample) => ({ ...sample, [topic]: { state: "refused", reason: "x" } }),
      "an absent topic with extra fields": (sample) => ({
        ...sample,
        [topic]: { state: "absent", value: {} },
      }),
      "a present topic without a value": (sample) => ({ ...sample, [topic]: { state: "present" } }),
      "an unknown enqueuer state": (sample) => ({
        ...sample,
        [topic]: { state: "present", value: { enqueuers: "partial" } },
      }),
    };
    for (const [name, change] of Object.entries(cases)) {
      test(name, async () => {
        const { world, desired } = deployed();
        assert.equal(await read(world, desired, change(sampleOf({}))), undefined);
        assert.equal(world.calls.length, 0);
      });
    }
  });

  test("refuses invalid inputs before any request", async () => {
    const { world, desired } = deployed();
    const queues = sampleOf({});
    assert.equal(await readQueueGrantState(), undefined);
    assert.equal(await read(world, { ...desired, environment_id: "wp-000000-1" }, queues), undefined);
    assert.equal(await read(world, desired, queues, { accessToken: "bad token" }), undefined);
    assert.equal(await read(world, desired, queues, { request: undefined }), undefined);
    assert.equal(await read(world, desired, queues, { now: "now" }), undefined);
    assert.equal(world.calls.length, 0);
  });

  describe("the stage lease", () => {
    test("a live lease before the reads", async () => {
      const { world, desired } = deployed();
      world.putObject(leaseKey(desired), { token: "deploy", expiresAt: now() + 1 });
      assert.equal(await read(world, desired, sampleOf({})), undefined);
    });

    test("an expired lease reads as no deploy", async () => {
      const { world, desired } = deployed();
      world.putObject(leaseKey(desired), { token: "deploy", expiresAt: now() - 1 });
      assert.deepEqual(await read(world, desired, sampleOf({})), expectedAll(world, desired));
    });

    test("a migrated stage", async () => {
      const { world, desired } = deployed();
      world.putObject(leaseKey(desired), { token: "migrated:dynamodb", expiresAt: 0 });
      assert.equal(await read(world, desired, sampleOf({})), undefined);
    });

    test("a lease taken during the reads", async () => {
      const { world, desired } = deployed();
      let taken = false;
      world.hooks.push((url) => {
        if (!taken && url.pathname.includes("/o/")) {
          taken = true;
          world.putObject(leaseKey(desired), { token: "deploy", expiresAt: now() + 60_000 });
        }
      });
      assert.equal(await read(world, desired, sampleOf({})), undefined);
    });
  });

  describe("state that moves during the reads", () => {
    test("a present row rewritten", async () => {
      const { world, desired } = deployed();
      const key = grantKey(desired, topic, "worker");
      let moved = false;
      world.hooks.push((url) => {
        if (!moved && url.pathname.includes("/o/")) {
          moved = true;
          world.putObject(key, world.objects.get(key).body);
        }
      });
      assert.equal(await read(world, desired, sampleOf({})), undefined);
    });

    test("a missing row created", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      world.deployGrants(desired, previewQueueTopics.filter((t) => t !== topic));
      let moved = false;
      world.hooks.push((url) => {
        if (!moved && url.pathname.includes("/o/")) {
          moved = true;
          world.putObject(grantKey(desired, topic, "api"), rowFor(desired, topic, "api"));
        }
      });
      assert.equal(await read(world, desired, sampleOf({ [topic]: "missing" })), undefined);
    });

    test("a present row deleted", async () => {
      const { world, desired } = deployed();
      let moved = false;
      world.hooks.push((url) => {
        if (!moved && url.pathname.includes("/o/")) {
          moved = true;
          world.objects.delete(grantKey(desired, "workspace-reservation-hold-cleanup", "api"));
        }
      });
      assert.equal(await read(world, desired, sampleOf({})), undefined);
    });
  });

  describe("uncertain reads", () => {
    const failing = (world, predicate, response) => {
      const inner = world.request;
      return async (input, options) => (predicate(new URL(input)) ? response() : inner(input, options));
    };
    const cases = {
      "an unreadable listing": [(url) => url.pathname.endsWith("/o"), () => Response.json({}, { status: 500 })],
      "a forbidden row": [(url) => url.pathname.includes("/o/"), () => Response.json({}, { status: 403 })],
      "a paged listing": [
        (url) => url.pathname.endsWith("/o"),
        () => Response.json({ items: [], nextPageToken: "more" }),
      ],
      "a redirect": [
        (url) => url.pathname.includes("/o/"),
        () => new Response(null, { status: 302, headers: { location: "https://example.com/" } }),
      ],
      "a throwing transport": [
        (url) => url.pathname.includes("/o/"),
        () => {
          throw new Error(`boom ${accessToken}`);
        },
      ],
      "a non-JSON row": [(url) => url.pathname.includes("/o/"), () => new Response("not json")],
    };
    for (const [name, [predicate, response]] of Object.entries(cases)) {
      test(name, async () => {
        const { world, desired } = deployed();
        const request = failing(world, predicate, response);
        assert.equal(await read(world, desired, sampleOf({}), { request }), undefined);
      });
    }
  });
});
