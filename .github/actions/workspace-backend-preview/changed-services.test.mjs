import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readChangedServices, verifyLiveChangedServices } from "./changed-services.mjs";
import {
  changedSandbox, emptyEtags, grantedEtag, headOf, leaseKey, revisionsPath, roles, serviceEtag, servicesPath, workers,
} from "./changed-services.test-utils.mjs";
import { rolloutResources } from "./changed-revisions.test-utils.mjs";

// Spelled out from the stack's declaration, independently of the reader.
const ids = {
  api: "PreviewEnvironmentApi",
  "tasks-worker": "PreviewEnvironmentTasksWorker",
  "scheduler-worker": "PreviewEnvironmentSchedulerWorker",
};
const invokers = Object.fromEntries(Object.entries(ids).map(([role, id]) => [role, `${id}Invoker`]));
const order = ["tasks-worker", "scheduler-worker", "api"];
const transitions = [null, ...order];
const moved = (through) => through === null ? [] : order.slice(0, order.indexOf(through) + 1);
const two = [headOf("1")];
const three = [headOf("1"), headOf("2")];

const given = (overrides, key, fallback) => Object.hasOwn(overrides, key) ? overrides[key] : fallback();

const read = (world, overrides = {}) => readChangedServices(
  given(overrides, "reader", () => world.reader()),
  given(overrides, "expected", () => world.expected()),
  given(overrides, "accounts", () => world.accounts()),
);

const verify = (world, receipt, overrides = {}) => verifyLiveChangedServices(
  given(overrides, "reader", () => world.reader()),
  given(overrides, "expected", () => world.expected()),
  receipt,
);

const isStorage = ({ url }) => url.startsWith("https://storage.googleapis.com/");
const generationOf = (world, key) => world.state.objects.get(key)?.generation;
const serviceName = (world, role) => world.live[role].service.name;
const resource = (world, name) => world.resources.get(name);

/** Every service's expected head, generation and tag at this transition. */
const expectedPins = (world) => Object.fromEntries(roles.map((role) => {
  const { service } = world.live[role];
  return [role, { uid: service.uid, createTime: service.createTime, generation: service.generation, etag: service.etag }];
}));

describe("readChangedServices", () => {
  for (const [label, history] of [["second head", two], ["third head", three]]) {
    for (const through of transitions) {
      test(`reads every role at its head for the ${label} through ${through}`, async () => {
        const world = changedSandbox({ history, through });
        const receipt = await read(world);
        assert.ok(receipt);
        for (const role of roles) {
          const atIncoming = moved(through).includes(role);
          assert.equal(receipt.pins[role].generation, String(history.length + (atIncoming ? 1 : 0)), role);
          assert.equal(world.live[role].current.head_sha, (atIncoming ? world.incoming : history.at(-1)).head_sha);
        }
        assert.deepEqual(receipt, {
          identities: Object.fromEntries(roles.map((role) => [ids[role], world.live[role].service.uid])),
          grants: {
            [invokers.api]: emptyEtags.api,
            [invokers["tasks-worker"]]: grantedEtag,
            [invokers["scheduler-worker"]]: grantedEtag,
          },
          generations: Object.fromEntries([
            ...roles.map((role) => [ids[role], generationOf(world, world.rowKey(ids[role]))]),
            ...workers.map((role) => [invokers[role], generationOf(world, world.rowKey(invokers[role]))]),
          ]),
          pins: expectedPins(world),
        });
        assert.equal(await verify(world, receipt), true);
      });
    }
  }

  test("sends only GETs, reads the lease twice and every retained revision once", async () => {
    const world = changedSandbox({ history: three, through: "tasks-worker" });
    assert.ok(await read(world));
    assert.ok(world.calls.every(({ options }) => (options.method ?? "GET") === "GET" && options.body === undefined));
    const leaseListings = world.calls.filter(({ url }) => url.includes(encodeURIComponent(leaseKey(world.desired))));
    assert.equal(leaseListings.length, 2);
    // Superseded: both earlier heads of the moved worker, the first of the others.
    const revisionReads = world.calls.filter(({ url }) => /\/revisions\/[^/?]+-c-[0-9a-f]{16}$/.test(url.split("?")[0]));
    assert.ok(revisionReads.length >= 4);
  });

  describe("refuses invalid input without any request", () => {
    const world = changedSandbox({ history: two, through: "scheduler-worker" });
    const expected = world.expected();
    const cases = {
      "no options": { reader: undefined },
      "an extra reader key": { reader: world.reader({ extra: true }) },
      "a non-function now": { reader: world.reader({ now: 1 }) },
      "a bad token": { reader: world.reader({ accessToken: "" }) },
      "no expected": { expected: undefined },
      "an extra expected key": { expected: { ...expected, extra: 1 } },
      "a missing through": { expected: (({ through, ...rest }) => rest)(expected) },
      "an unknown through": { expected: { ...expected, through: "frontend" } },
      "an undefined through": { expected: { ...expected, through: undefined } },
      "an empty history": { expected: { ...expected, history: [] } },
      "a history holding the incoming head": { expected: { ...expected, history: [...two, headOf("9")] } },
      "a history on another branch": {
        expected: { ...expected, history: [headOf("0", { database_branch_id: "br-other" }), ...two] },
      },
      "a rollout of another head": { expected: { ...expected, rollout: { ...expected.rollout, head_sha: "8".repeat(40) } } },
      "a rollout of another environment": {
        expected: { ...expected, rollout: { ...expected.rollout, environment_id: "wp-other" } },
      },
      "a rollout reusing a prior deployment": {
        expected: { ...expected, rollout: { ...expected.rollout, deployment_id: two[0].deployment_id } },
      },
      "a rollout on another branch": {
        expected: { ...expected, rollout: { ...expected.rollout, database_branch_id: "br-other" } },
      },
      "a malformed digest": {
        expected: { ...expected, rollout: { ...expected.rollout, image_digest: "sha256:1" } },
      },
      "an image at another digest": {
        expected: { ...expected, rollout: { ...expected.rollout, image: `${world.desired.resources.image_repository}@sha256:${"7".repeat(64)}` } },
      },
      "another writer": { expected: { ...expected, writerEndpoint: "f".repeat(64) } },
      "a reused callback": { expected: { ...expected, callbackOriginDigest: expected.history[0].callback_origin_digest } },
      "no callback": { expected: { ...expected, callbackOriginDigest: undefined } },
      "no accounts": { accounts: undefined },
      "a missing account": { accounts: (({ worker, ...rest }) => rest)(world.accounts()) },
      "an account without a unique ID": { accounts: { ...world.accounts(), api: { generation: "1" } } },
    };
    for (const [label, overrides] of Object.entries(cases)) {
      test(label, async () => {
        const before = world.calls.length;
        assert.equal(await read(world, overrides), undefined);
        assert.equal(world.calls.length, before);
      });
    }
  });

  describe("refuses a live rollout that drifted from its selector", () => {
    test("a moved role still serving the outgoing head", async () => {
      const world = changedSandbox({ history: two, through: null });
      assert.equal(await read(world, { expected: { ...world.expected(), through: "tasks-worker" } }), undefined);
    });

    test("an unmoved role already serving the incoming head", async () => {
      const world = changedSandbox({ history: two, through: "scheduler-worker" });
      assert.equal(await read(world, { expected: { ...world.expected(), through: "tasks-worker" } }), undefined);
    });

    test("a history missing the oldest head", async () => {
      const world = changedSandbox({ history: three, through: "tasks-worker" });
      assert.equal(await read(world, { expected: { ...world.expected(), history: [three[1]] } }), undefined);
    });

    test("a rollout at another deployment than the moved revisions", async () => {
      const world = changedSandbox({ history: two, through: "api" });
      const expected = world.expected();
      assert.equal(await read(world, {
        expected: { ...expected, rollout: { ...expected.rollout, deployment_id: "dpl_other" } },
      }), undefined);
    });
  });

  describe("refuses live drift", () => {
    const refuses = (label, change, { history = three, through = "tasks-worker" } = {}) =>
      test(label, async () => {
        const world = changedSandbox({ history, through });
        change(world);
        assert.equal(await read(world), undefined);
      });

    refuses("a service at another generation", (world) => {
      Object.assign(world.live.api.service, { generation: "4", observedGeneration: "4" });
    });
    refuses("a numeric observed generation", (world) => {
      const {service}=world.live.api;
      service.observedGeneration=Number(service.generation);
    });
    refuses("an unhealthy service", (world) => {
      world.live["scheduler-worker"].service.terminalCondition.state = "CONDITION_FAILED";
    });
    refuses("a stale route still configured while the status looks ready", (world) => {
      const { service } = world.live.api;
      service.traffic.push({ ...service.traffic[0], tag: "c-0123456789abcdef", percent: 0 });
    });
    refuses("a tag going to the wrong service in the desired traffic split", (world) => {
      world.live.api.service.traffic[0].revision = world.live["tasks-worker"].service.traffic[0].revision;
    });
    refuses("an unpinned route that follows the latest revision", (world) => {
      world.live.api.service.traffic[0].type = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST";
    });
    refuses("a missing or malformed traffic specification", (world) => {
      delete world.live.api.service.traffic;
    });
    refuses("a stale prior tag still routed beside the head", (world) => {
      const { service } = world.live["tasks-worker"];
      const prior = `${world.desired.resources.services["tasks-worker"]}-c-${three[1].head_sha.slice(0, 16)}`;
      service.trafficStatuses.push({
        type: "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION", revision: prior, percent: 0, tag: `c-${three[1].head_sha.slice(0, 16)}`,
      });
    });
    refuses("a retired revision missing from the region", (world) => {
      world.resources.delete(world.live.api.revisions[0].name);
    });
    refuses("an unexpected extra revision", (world) => {
      const { revisions } = rolloutResources({ pr: 17, history: [headOf("5")], incoming: headOf("6") });
      const stray = revisions.find((revision) => revision.name.includes(world.desired.resources.services.api));
      world.resources.set(stray.name, stray);
    });
    refuses("a superseded revision rebound to another deployment", (world) => {
      const revision = world.live.api.revisions[0];
      revision.containers[0].env.find(({ name }) => name === "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = "dpl_other";
    });
    refuses("an unmoved service serving another image", (world) => {
      const [container] = world.live.api.revisions.at(-1).containers;
      container.image = `${container.image.split("@")[0]}@sha256:${"7".repeat(64)}`;
    });
    refuses("a moved worker bound to another callback", (world) => {
      const [container] = world.live["tasks-worker"].revisions.at(-1).containers;
      container.env.find(({ name }) => name === "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256").value = "f".repeat(64);
    });
    refuses("a moved service bound to another writer", (world) => {
      const [container] = world.live["tasks-worker"].revisions.at(-1).containers;
      container.env.find(({ name }) => name === "WORKSPACE_PREVIEW_DATABASE_ENDPOINT").value = "f".repeat(64);
    });
    refuses("an unmoved service bound to another branch", (world) => {
      const [container] = world.live["scheduler-worker"].revisions.at(-1).containers;
      container.env.find(({ name }) => name === "WORKSPACE_PREVIEW_NEON_BRANCH_ID").value = "br-other-branch";
    });
    refuses("an api admitting its invoker", (world) => {
      const policy = world.live.api.policy;
      policy.bindings = [{ role: "roles/run.invoker", members: [`serviceAccount:${world.desired.resources.service_accounts["frontend-invoker"]}`] }];
    });
    refuses("a worker with another member", (world) => {
      world.live["tasks-worker"].policy.bindings[0].members.push(
        `serviceAccount:${world.desired.resources.service_accounts["scheduler-invoker"]}`);
    });
    refuses("a worker without its invoker", (world) => {
      delete world.live["scheduler-worker"].policy.bindings;
    });
    refuses("a service at a non-canonical etag", (world) => {
      world.live.api.service.etag = "";
    });
    refuses("a revision bound to the second database secret version", (world) => {
      const revision = world.live["tasks-worker"].revisions.at(-1);
      revision.containers[0].env.find(({ name }) => name === "DATABASE_URL").valueSource.secretKeyRef.version = "2";
    });
    refuses("a missing service", (world) => {
      world.resources.delete(world.live.api.service.name);
    });
  });

  describe("refuses settled state drift", () => {
    const refuses = (label, change, { history = two, through = "tasks-worker" } = {}) =>
      test(label, async () => {
        const world = changedSandbox({ history, through });
        change(world);
        assert.equal(await read(world), undefined);
      });
    const row = (world, logicalId) => world.state.objects.get(world.rowKey(logicalId)).body;

    refuses("a service row at another live generation", (world) => {
      row(world, ids["scheduler-worker"]).attr.generation = "2";
    });
    refuses("a row still naming the outgoing revision after the move", (world) => {
      const attr = row(world, ids["tasks-worker"]).attr;
      attr.latestReadyRevision = attr.latestCreatedRevision =
        world.live["tasks-worker"].revisions[0].name;
    });
    refuses("a first-generation row marked updated", (world) => {
      row(world, ids.api).status = "updated";
    });
    refuses("a later-generation row marked created", (world) => {
      row(world, ids["tasks-worker"]).status = "created";
    });
    refuses("an interrupted row", (world) => {
      row(world, ids.api).status = "updating";
    });
    refuses("a row keeping old attributes", (world) => {
      row(world, ids["tasks-worker"]).old = {};
    });
    refuses("a service and its row agreeing on a generation the rollout does not give", (world) => {
      const { service } = world.live["scheduler-worker"];
      Object.assign(service, { generation: "3", observedGeneration: "3" });
      Object.assign(row(world, ids["scheduler-worker"]), { status: "updated" });
      row(world, ids["scheduler-worker"]).attr.generation = "3";
    }, { history: three });
    refuses("a missing service row", (world) => {
      world.state.objects.delete(world.rowKey(ids.api));
    });
    refuses("a stale api invoker row", (world) => {
      world.state.putObject(world.rowKey(invokers.api), structuredClone(row(world, invokers["tasks-worker"])));
    });
    refuses("a missing worker invoker row", (world) => {
      world.state.objects.delete(world.rowKey(invokers["scheduler-worker"]));
    });
    refuses("a worker invoker row for another member", (world) => {
      const grant = row(world, invokers["tasks-worker"]);
      grant.props.member = grant.attr.member = `serviceAccount:${world.desired.resources.service_accounts["frontend-invoker"]}`;
    });

    test("a runtime unique ID other than the account's", async () => {
      const world = changedSandbox({ history: two, through: "api" });
      const accounts = world.accounts();
      accounts.worker = { ...accounts.worker, uniqueId: "1999" };
      assert.equal(await read(world, { accounts }), undefined);
    });
  });

  describe("refuses a lease or state that moves", () => {
    test("a held lease", async () => {
      const world = changedSandbox();
      world.state.putObject(leaseKey(world.desired), { token: "deploy", expiresAt: 2_000_000 });
      assert.equal(await read(world), undefined);
    });

    test("a migrated lease", async () => {
      const world = changedSandbox();
      world.state.putObject(leaseKey(world.desired), { token: "migrated:dynamodb", expiresAt: 0 });
      assert.equal(await read(world), undefined);
    });

    test("a lease taken during the reads", async () => {
      const world = changedSandbox({ history: three, through: "scheduler-worker" });
      let taken = false;
      world.hooks.push((url) => {
        if (!taken && url.pathname.endsWith("/revisions")) {
          taken = true;
          world.state.putObject(leaseKey(world.desired), { token: "deploy", expiresAt: 2_000_000 });
        }
      });
      assert.equal(await read(world), undefined);
      assert.ok(taken);
    });

    test("a service row rewritten during the reads", async () => {
      const world = changedSandbox({ history: two, through: "api" });
      const key = world.rowKey(ids.api);
      let moved = false;
      world.hooks.push((url) => {
        if (!moved && url.searchParams.get("alt") === "media" && url.pathname.endsWith(encodeURIComponent(key))) {
          moved = true;
          world.state.putObject(key, world.state.objects.get(key).body);
        }
      });
      assert.equal(await read(world), undefined);
      assert.ok(moved);
    });

    test("an api invoker row appearing during the reads", async () => {
      const world = changedSandbox({ history: two, through: "api" });
      let added = false;
      world.hooks.push((url) => {
        if (!added && url.pathname.endsWith(":getIamPolicy")) {
          added = true;
          world.state.putObject(world.rowKey(invokers.api), { kind: "resource" });
        }
      });
      assert.equal(await read(world), undefined);
    });
  });

  describe("sibling isolation", () => {
    test("ignores another PR's services and revisions at the same heads", async () => {
      const world = changedSandbox({ history: three, through: "scheduler-worker" });
      const sibling = rolloutResources({ pr: 12, history: three, incoming: world.incoming, through: "api" });
      world.extra.services.push(...sibling.services);
      world.extra.revisions.push(...sibling.revisions);
      const receipt = await read(world);
      assert.ok(receipt);
      assert.equal(await verify(world, receipt), true);
    });

    test("refuses a foreign revision claiming the PR's labels", async () => {
      const world = changedSandbox({ history: two, through: "tasks-worker" });
      const labels = structuredClone(world.live.api.service.labels);
      world.extra.revisions.push({ name: `${world.live.api.service.name}-x/revisions/stray`, labels });
      assert.equal(await read(world), undefined);
    });
  });

  test("refuses a provider error and never throws on a throwing transport", async () => {
    const world = changedSandbox();
    world.override = (url) => url.pathname === servicesPath ? Response.json({}, { status: 500 }) : undefined;
    assert.equal(await read(world), undefined);
    assert.equal(await read(world, { reader: world.reader({ request: () => { throw new Error("boom"); } }) }), undefined);
  });
});

describe("verifyLiveChangedServices", () => {
  const setup = async (options) => {
    const world = changedSandbox(options);
    const receipt = await read(world);
    assert.ok(receipt);
    world.calls.length = 0;
    return { world, receipt };
  };

  test("sends no state or lease request", async () => {
    const { world, receipt } = await setup({ history: three, through: "scheduler-worker" });
    assert.equal(await verify(world, receipt), true);
    assert.ok(world.calls.length > 0);
    assert.equal(world.calls.filter(isStorage).length, 0);
    assert.ok(world.calls.some(({ url }) => new URL(url).pathname === revisionsPath));
  });

  test("ignores the receipt's generations", async () => {
    const { world, receipt } = await setup({ history: two, through: "api" });
    assert.equal(await verify(world, { ...receipt, generations: {} }), true);
  });

  describe("refuses a receipt or input that does not match, without any request", () => {
    const cases = {
      "no receipt": () => undefined,
      "no pins": ({ pins, ...rest }) => rest,
      "a missing pin": (receipt) => ({ ...receipt, pins: (({ api, ...rest }) => rest)(receipt.pins) }),
      "an extra pin key": (receipt) => ({ ...receipt, pins: { ...receipt.pins, api: { ...receipt.pins.api, more: "1" } } }),
      "a non-string pin": (receipt) => ({ ...receipt, pins: { ...receipt.pins, api: { ...receipt.pins.api, generation: 1 } } }),
      "an identity other than its pin": (receipt) => ({
        ...receipt, identities: { ...receipt.identities, [ids.api]: receipt.identities[ids["tasks-worker"]] },
      }),
      "a missing grant": (receipt) => ({
        ...receipt, grants: (({ [invokers.api]: _, ...rest }) => rest)(receipt.grants),
      }),
      "an extra grant": (receipt) => ({ ...receipt, grants: { ...receipt.grants, PreviewEnvironmentFrontendInvoker: "x" } }),
    };
    for (const [label, change] of Object.entries(cases)) {
      test(label, async () => {
        const { world, receipt } = await setup({ history: two, through: "tasks-worker" });
        assert.equal(await verify(world, change(structuredClone(receipt))), false);
        assert.equal(world.calls.length, 0);
      });
    }

    test("an invalid selector", async () => {
      const { world, receipt } = await setup({ history: two, through: "tasks-worker" });
      assert.equal(await verify(world, receipt, { expected: { ...world.expected(), through: "worker" } }), false);
      assert.equal(await verify(world, receipt, { reader: world.reader({ extra: 1 }) }), false);
      assert.equal(world.calls.length, 0);
    });
  });

  describe("refuses live drift from the receipt", () => {
    const refuses = (label, change, { history = three, through = "scheduler-worker" } = {}) =>
      test(label, async () => {
        const { world, receipt } = await setup({ history, through });
        change(world, receipt);
        assert.equal(await verify(world, receipt), false);
        assert.equal(world.calls.filter(isStorage).length, 0);
      });

    refuses("a service etag that changed", (world) => {
      world.live.api.service.etag = serviceEtag("api", "other");
    });
    refuses("a service recreated with another uid", (world) => {
      world.live["tasks-worker"].service.uid = "00000000-0000-4000-8000-000000000000";
    });
    refuses("a service with another create time", (world) => {
      world.live["scheduler-worker"].service.createTime = "2026-12-01T00:00:00.000000001Z";
    });
    refuses("a worker policy at another etag", (world) => {
      world.live["tasks-worker"].policy.etag = "BwYh3Q9zZ9E=";
    });
    refuses("an api policy at another etag", (world) => {
      world.live.api.policy.etag = "BwYh3Q9zZ8E=";
    });
    refuses("the selector moved past the observed services", (world, receipt) => {
      receipt.pins["api"].generation = "4";
    });
    refuses("a retired revision gone", (world) => {
      world.resources.delete(world.live["scheduler-worker"].revisions[0].name);
    });
    refuses("a stray service of the PR", (world) => {
      world.extra.services.push({ name: `${serviceName(world, "api")}-x`, labels: structuredClone(world.live.api.service.labels) });
    });
    refuses("a stale tag routed beside the head", (world) => {
      const { service } = world.live.api;
      service.trafficStatuses.push({ ...service.trafficStatuses[0], percent: 0, tag: "c-0000000000000000" });
    });
  });

  test("refuses when the outgoing head's selector no longer matches", async () => {
    const { world, receipt } = await setup({ history: two, through: "tasks-worker" });
    assert.equal(await verify(world, receipt, { expected: { ...world.expected(), through: "scheduler-worker" } }), false);
    assert.equal(resource(world, serviceName(world, "api")).generation, "1");
  });
});
