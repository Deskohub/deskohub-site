import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  readDeliveryServices, readUpdatedDeliveryServices, verifyLiveDeliveryServices, verifyLiveUpdatedDeliveryServices,
} from "./delivery-services.mjs";
import { emptyEtags, grantedEtag, headOf, headsAt, updatedSandbox, workers } from "./changed-delivery-services.test-utils.mjs";
import { leaseKey, revisionsPath, roles, servicesPath } from "./changed-services.test-utils.mjs";
import { deliverySandbox, desiredFor, expectedFor as firstExpectedFor, accountsFor, readerFor } from "./delivery-services.test-utils.mjs";
import { revisionAt } from "./changed-revisions.test-utils.mjs";
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { serviceGrant } from "./service-grants.test-utils.mjs";

const ids = {
  api: "PreviewEnvironmentApi",
  "tasks-worker": "PreviewEnvironmentTasksWorker",
  "scheduler-worker": "PreviewEnvironmentSchedulerWorker",
};
const invokers = Object.fromEntries(Object.entries(ids).map(([role, id]) => [role, `${id}Invoker`]));

// Spelled out from the delivery plan, independently of the reader.
const steps = [
  "tasks-worker-invoker", "scheduler-worker-invoker",
  "tasks-worker-service", "scheduler-worker-service", "api-service",
  "database-access", "database-secret", "tasks-invocation",
  "api-account", "worker-account", "tasks-invoker-account", "scheduler-invoker-account", "frontend-invoker-account",
];
const survivors = (afterStep) => {
  const done = new Set(steps.slice(0, steps.indexOf(afterStep) + 1));
  const services = roles.filter((role) => !done.has(`${role}-service`));
  const grants = workers.filter((role) => services.includes(role) && !done.has(`${role}-invoker`));
  return { services, grants };
};

const at = (generation, afterStep = null, pr = 17) => updatedSandbox({ pr, ...headsAt(generation), afterStep });

const given = (overrides, key, fallback) => Object.hasOwn(overrides, key) ? overrides[key] : fallback();

const read = (world, afterStep = null, overrides = {}) => readUpdatedDeliveryServices(
  given(overrides, "reader", () => world.reader()),
  afterStep,
  given(overrides, "expected", () => world.expected()),
  given(overrides, "accounts", () => world.accounts(afterStep)),
);

const verify = (world, afterStep, receipt, overrides = {}) => verifyLiveUpdatedDeliveryServices(
  given(overrides, "reader", () => world.reader()),
  afterStep,
  given(overrides, "expected", () => world.expected()),
  receipt,
);

const generationOf = (world, logicalId) => world.state.objects.get(world.rowKey(logicalId))?.generation;
const rowOf = (world, logicalId) => world.state.objects.get(world.rowKey(logicalId)).body;
const hasObjectRead = (world) => world.calls.some(({ url }) => new URL(url).origin !== "https://run.googleapis.com");

/** The receipt `read` must return for `world` at `afterStep`. */
const receiptOf = (world, afterStep) => {
  const { services, grants } = survivors(afterStep);
  return {
    pins: Object.fromEntries(services.map(role=>{
      const {uid,createTime,generation,etag}=world.live[role].service;
      return [role,{uid,createTime,generation,etag}];
    })),
    identities: Object.fromEntries(services.map((role) => [ids[role], world.live[role].service.uid])),
    grants: Object.fromEntries(services.map((role) => [
      invokers[role], grants.includes(role) ? grantedEtag : emptyEtags[role],
    ])),
    generations: Object.fromEntries([
      ...services.map((role) => ids[role]), ...grants.map((role) => invokers[role]),
    ].map((id) => [id, generationOf(world, id)])),
  };
};

describe("readUpdatedDeliveryServices", () => {
  for (const generation of [2, 3]) {
    test(`at generation ${generation} keeps exactly the survivors after each step and verifies live`, async () => {
      for (const afterStep of [null, ...steps]) {
        const world = at(generation, afterStep);
        for (const role of survivors(afterStep).services) {
          assert.equal(world.live[role].service.generation, String(generation));
          assert.equal(world.live[role].revisions.length, generation);
        }
        const receipt = await read(world, afterStep);
        assert.deepEqual(receipt, receiptOf(world, afterStep), `${generation} ${afterStep}`);
        assert.equal(await verify(world, afterStep, receipt), true, `${generation} ${afterStep}`);
      }
    });
  }

  test("reads every retained revision of the survivors and none of a departed service", async () => {
    const world = at(3, "tasks-worker-service");
    assert.ok(await read(world, "tasks-worker-service"));
    const paths = world.calls.map(({ url }) => decodeURIComponent(new URL(url).pathname));
    for (const role of ["api", "scheduler-worker"]) {
      for (const revision of world.live[role].revisions) {
        assert.ok(paths.includes(`/v2/${revision.name}`), revision.name);
      }
    }
    for (const revision of world.live["tasks-worker"].revisions.slice(0, -1)) {
      assert.ok(!paths.includes(`/v2/${revision.name}`), revision.name);
    }
    assert.ok(paths.includes(servicesPath) && paths.includes(revisionsPath));
    for (const { options } of world.calls) {
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
    }
  });

  test("after the API service every map is empty and both lists must be too", async () => {
    const world = at(2, "api-service");
    assert.deepEqual(await read(world, "api-service"), { identities: {}, grants: {}, generations: {}, pins:{} });
    world.extra.revisions.push(structuredClone(revisionAt(17, "api", world.history[0])));
    assert.equal(await read(world, "api-service"), undefined);
  });

  test("the first-head pair refuses an updated preview and the update pair a first-head one", async () => {
    const world = at(2);
    const first = { ...world.expected() };
    delete first.history;
    assert.equal(await readDeliveryServices(world.reader(), null, first, world.accounts()), undefined);
    const receipt = await read(world);
    assert.ok(receipt);
    assert.equal(await verifyLiveDeliveryServices(world.reader(), null, first, receipt), false);
    // History alone never lifts the first-head pair past the first generation.
    assert.equal(await readDeliveryServices(world.reader(), null, world.expected(), world.accounts()), undefined);

    const initial = deliverySandbox();
    const desired = desiredFor(17);
    initial.deploy(desired);
    const expected = { ...firstExpectedFor(desired), history: [headOf("1")] };
    assert.equal(await readUpdatedDeliveryServices(readerFor(initial, desired), null, expected, accountsFor(desired)), undefined);
  });

  describe("refuses a history before any request", () => {
    const cases = {
      "no history": (expected) => { delete expected.history; },
      "an empty history": (expected) => { expected.history = []; },
      "a history that is not an array": (expected) => { expected.history = { 0: headOf("1"), length: 1 }; },
      "the desired head in its history": (expected) => { expected.history.push(headOf("2")); },
      "a sibling head sharing the desired revision tag": (expected) => {
        expected.history.push(headOf("3", { head_sha: `${expected.rollout.head_sha.slice(0, 16)}${"0".repeat(24)}` }));
      },
      "a repeated head": (expected) => { expected.history.push(structuredClone(expected.history[0])); },
      "the desired deployment in its history": (expected) => {
        expected.history[0].deployment_id = expected.rollout.deployment_id;
      },
      "two heads with one deployment": (expected) => {
        expected.history.push(headOf("3", { deployment_id: expected.history[0].deployment_id }));
      },
      "another branch": (expected) => { expected.history[0].database_branch_id = "br-other-branch"; },
      "another writer": (expected) => { expected.history[0].writer_endpoint = "f".repeat(64); },
      "a malformed head": (expected) => { expected.history[0].image_digest = "sha256:short"; },
      "an extra head field": (expected) => { expected.history[0].through = "api"; },
      "a history accessor": (expected) => {
        const history = expected.history;
        delete expected.history;
        Object.defineProperty(expected, "history", { enumerable: true, get: () => history });
      },
      "a non-enumerable history": (expected) => {
        const history = expected.history;
        delete expected.history;
        Object.defineProperty(expected, "history", { enumerable: false, value: history });
      },
    };
    for (const [name, change] of Object.entries(cases)) {
      test(name, async () => {
        const world = at(2);
        const receipt = await read(world);
        assert.ok(receipt);
        world.calls.length = 0;
        const expected = world.expected();
        change(expected);
        assert.equal(await read(world, null, { expected }), undefined);
        assert.equal(await verify(world, null, receipt, { expected }), false);
        assert.equal(world.calls.length, 0);
      });
    }
  });

  test("refuses a rollout the services are not bound to before any request", async () => {
    const changes = [
      (expected) => { expected.rollout.deployment_id = "dpl_other"; },
      (expected) => { expected.rollout.image_digest = headOf("8").image_digest; },
      (expected) => { expected.writerEndpoint = "f".repeat(64); },
      (expected) => { expected.rollout.database_branch_id = "br-other-branch"; },
      (expected) => { expected.rollout.head_sha = headOf("8").head_sha; },
    ];
    for (const [index, change] of changes.entries()) {
      const world = at(2);
      const expected = world.expected();
      change(expected);
      assert.equal(await read(world, null, { expected }), undefined, String(index));
    }
  });

  test("refuses a history that is shorter or longer than the live one", async () => {
    const world = at(3);
    const shorter = world.expected();
    shorter.history.shift();
    assert.equal(await read(world, null, { expected: shorter }), undefined);
    const longer = world.expected();
    longer.history.unshift(headOf("7"));
    assert.equal(await read(world, null, { expected: longer }), undefined);
  });

  describe("refuses stale or absent revisions", () => {
    const cases = {
      "an absent historical revision": (world) => {
        world.resources.delete(world.live.api.revisions[0].name);
      },
      "a historical revision bound to another deployment": (world) => {
        const revision = world.live["scheduler-worker"].revisions[1];
        revision.containers[0].env.find(({ name }) => name === "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = "dpl_other";
      },
      "a historical revision marked for deletion": (world) => {
        world.live.api.revisions[0].deleteTime = "2026-12-01T00:00:00Z";
      },
      "an absent current revision": (world) => {
        world.resources.delete(world.live.api.revisions.at(-1).name);
      },
      "an unlisted extra revision": (world) => {
        world.extra.revisions.push(structuredClone(revisionAt(17, "api", headOf("7"))));
      },
      "a lingering revision of a departed service": (world) => {
        world.extra.revisions.push(structuredClone(world.live["tasks-worker"].revisions[0]));
      },
    };
    for (const [name, change] of Object.entries(cases)) {
      test(name, async () => {
        const afterStep = "tasks-worker-service";
        const world = at(3, afterStep);
        const receipt = await read(world, afterStep);
        assert.ok(receipt);
        change(world);
        assert.equal(await read(world, afterStep), undefined);
        assert.equal(await verify(world, afterStep, receipt), false);
      });
    }

    test("a historical revision bound to another deployment, with no service left", async () => {
      const world = at(2, "api-service");
      world.extra.revisions.push(structuredClone(world.live.api.revisions[0]));
      assert.equal(await read(world, "api-service"), undefined);
    });
  });

  describe("refuses Cloud Run drift", () => {
    const headTag = (world, index) => [...world.history, world.incoming][index].head_sha.slice(0, 16);
    const route = (world, role, index) => ({ revision: world.live[role].revisions[index].name, tag: `c-${headTag(world, index)}` });
    const cases = {
      "a generation past the history": (world) => {
        Object.assign(world.live.api.service, { generation: "4", observedGeneration: "4" });
      },
      "a generation behind the history": (world) => {
        Object.assign(world.live.api.service, { generation: "2", observedGeneration: "2" });
      },
      "a numeric observed generation": (world) => { world.live.api.service.observedGeneration = 3; },
      "an observed generation behind": (world) => { world.live.api.service.observedGeneration = "2"; },
      "a requested extra tag": (world) => {
        const [current] = world.live.api.service.traffic;
        const { revision, tag } = route(world, "api", 0);
        world.live.api.service.traffic = [{ ...current, percent: 100 }, { ...current, revision, tag, percent: 0 }];
      },
      "a reported extra tag": (world) => {
        const [current] = world.live["scheduler-worker"].service.trafficStatuses;
        const { revision, tag } = route(world, "scheduler-worker", 1);
        world.live["scheduler-worker"].service.trafficStatuses.push({ ...current, revision, tag, percent: 0 });
      },
      "a requested split": (world) => {
        const [current] = world.live.api.service.traffic;
        const { revision } = route(world, "api", 1);
        world.live.api.service.traffic = [
          { ...current, percent: 50 }, { type: current.type, revision, percent: 50 },
        ];
      },
      "a request for the latest revision": (world) => {
        world.live.api.service.traffic = [{ type: "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST", percent: 100 }];
      },
      "a request for an older revision": (world) => {
        const { revision, tag } = route(world, "tasks-worker", 1);
        world.live["tasks-worker"].service.traffic = [{ ...world.live["tasks-worker"].service.traffic[0], revision, tag }];
      },
      "no requested traffic": (world) => { delete world.live.api.service.traffic; },
      "a service still serving an older head": (world) => {
        const { service, revisions } = world.live["tasks-worker"];
        const older = revisions[1];
        const tag = `c-${headTag(world, 1)}`;
        for (const routes of [service.traffic, service.trafficStatuses]) {
          Object.assign(routes[0], { revision: older.name.split("/").at(-1), tag });
        }
        service.latestReadyRevision = older.name;
        service.latestCreatedRevision = older.name;
      },
      "a worker policy emptied before its step": (world) => {
        delete world.live["tasks-worker"].policy.bindings;
      },
      "an API policy that grants": (world) => {
        world.live.api.policy.bindings = [{ role: "roles/run.invoker", members: [serviceGrant(world.desired, "api").member] }];
      },
      "another uid": (world) => { world.live.api.service.uid = "00000000-0000-4000-8000-000000000000"; },
    };
    for (const [name, change] of Object.entries(cases)) {
      test(name, async () => {
        const world = at(3);
        const receipt = await read(world);
        assert.ok(receipt);
        change(world);
        assert.equal(await read(world), undefined);
        assert.equal(await verify(world, null, receipt), false);
      });
    }

    test("a worker policy still granting after its grant retired", async () => {
      const world = at(2, "tasks-worker-invoker");
      world.live["tasks-worker"].policy.bindings = [
        { role: "roles/run.invoker", members: [serviceGrant(world.desired, "tasks-worker").member] },
      ];
      assert.equal(await read(world, "tasks-worker-invoker"), undefined);
    });

    test("a departed service that is back", async () => {
      const world = at(2, "scheduler-worker-service");
      const receipt = await read(world, "scheduler-worker-service");
      assert.ok(receipt);
      const { service, policy, revisions } = world.live["scheduler-worker"];
      world.resources.set(service.name, service);
      world.resources.set(`${service.name}:getIamPolicy`, policy);
      for (const revision of revisions) world.resources.set(revision.name, revision);
      assert.equal(await read(world, "scheduler-worker-service"), undefined);
      assert.equal(await verify(world, "scheduler-worker-service", receipt), false);
    });

    test("a departed service Google does not affirm as gone", async () => {
      const world = at(2, "tasks-worker-service");
      const name = world.live["tasks-worker"].service.name;
      world.override = (url) => decodeURIComponent(url.pathname) === `/v2/${name}`
        ? Response.json({ error: { code: 403 } }, { status: 403 }) : undefined;
      assert.equal(await read(world, "tasks-worker-service"), undefined);
    });
  });

  describe("refuses stale state", () => {
    const cases = {
      "a created service row": (world) => { rowOf(world, ids.api).status = "created"; },
      "a service row with old": (world) => { rowOf(world, ids["scheduler-worker"]).old = {}; },
      "a service row at an older revision": (world) => {
        const row = rowOf(world, ids["scheduler-worker"]);
        row.attr.latestReadyRevision = world.live["scheduler-worker"].revisions[1].name;
        row.attr.latestCreatedRevision = row.attr.latestReadyRevision;
      },
      "a service row at another generation": (world) => { rowOf(world, ids.api).attr.generation = "2"; },
      "a departed service row that remains": (world) => {
        world.putRow("tasks-worker");
      },
      "a retired grant row that remains": (world) => {
        world.state.putObject(world.rowKey(invokers["scheduler-worker"]),
          memberRow(invokers["scheduler-worker"], serviceGrant(world.desired, "scheduler-worker")));
      },
      "an API invoker row": (world) => {
        world.state.putObject(world.rowKey(invokers.api), memberRow(invokers.api, serviceGrant(world.desired, "api")));
      },
    };
    for (const [name, change] of Object.entries(cases)) {
      test(name, async () => {
        const afterStep = "tasks-worker-service";
        const world = at(3, afterStep);
        assert.ok(await read(world, afterStep));
        change(world);
        assert.equal(await read(world, afterStep), undefined);
      });
    }

    test("a state one step behind or ahead of afterStep", async () => {
      const world = at(2, "scheduler-worker-invoker");
      assert.equal(await read(world, "tasks-worker-invoker", { accounts: world.accounts("tasks-worker-invoker") }), undefined);
      assert.equal(await read(world, "tasks-worker-service", { accounts: world.accounts("tasks-worker-service") }), undefined);
    });

    test("accounts other than exactly the present ones with the recorded runtime", async () => {
      const world = at(2);
      const missing = world.accounts();
      delete missing.worker;
      assert.equal(await read(world, null, { accounts: missing }), undefined);
      const foreign = world.accounts();
      foreign.api = { ...foreign.api, uniqueId: "1999" };
      assert.equal(await read(world, null, { accounts: foreign }), undefined);
    });
  });

  test("a same-head sibling PR at another step changes nothing", async () => {
    const world = at(3, "scheduler-worker-invoker");
    const receipt = await read(world, "scheduler-worker-invoker");
    assert.ok(receipt);
    const sibling = at(3, "api-service", 18);
    assert.equal(sibling.desired.version.head_sha, world.desired.version.head_sha);
    // Both PRs share one region: the sibling's resources join this list.
    for (const item of sibling.resources.values()) {
      if (item.containers) world.extra.revisions.push(structuredClone(item));
      if (item.trafficStatuses) world.extra.services.push(structuredClone(item));
    }
    const live = at(3, null, 18);
    for (const item of live.resources.values()) {
      if (item.containers) world.extra.revisions.push(structuredClone(item));
      if (item.trafficStatuses) world.extra.services.push(structuredClone(item));
    }
    world.calls.length = 0;
    assert.deepEqual(await read(world, "scheduler-worker-invoker"), receipt);
    assert.ok(!world.calls.some(({ url }) => decodeURIComponent(url).includes(sibling.desired.environment_id)));
    assert.equal(await verify(world, "scheduler-worker-invoker", receipt), true);
  });

  describe("refuses a lease or state that moves", () => {
    test("a held lease", async () => {
      const world = at(2);
      world.state.putObject(leaseKey(world.desired), { token: "deploy", expiresAt: 2_000_000 });
      assert.equal(await read(world), undefined);
    });

    test("a migrated lease", async () => {
      const world = at(2);
      world.state.putObject(leaseKey(world.desired), { token: "migrated:dynamodb", expiresAt: 0 });
      assert.equal(await read(world), undefined);
    });

    const changes = {
      "a lease taken during the reads": (world) => {
        world.state.putObject(leaseKey(world.desired), { token: "deploy", expiresAt: 2_000_000 });
      },
      "a service row rewritten during the reads": (world) => world.putRow("api"),
      "a grant row rewritten during the reads": (world) => {
        world.state.putObject(world.rowKey(invokers["tasks-worker"]),
          memberRow(invokers["tasks-worker"], serviceGrant(world.desired, "tasks-worker")));
      },
    };
    for (const [name, change] of Object.entries(changes)) {
      test(name, async () => {
        const world = at(2);
        let fired = false;
        world.hooks.push((url) => {
          if (!fired && url.pathname === revisionsPath) {
            fired = true;
            change(world);
          }
        });
        assert.equal(await read(world), undefined);
        assert.ok(fired);
      });
    }
  });

  test("never throws on a transport that throws", async () => {
    const world = at(2);
    world.override = () => { throw new Error("boom"); };
    assert.equal(await read(world), undefined);
    assert.equal(await verify(world, null, { identities: {}, grants: {} }), false);
  });
});

describe("verifyLiveUpdatedDeliveryServices", () => {
  test("matches the receipt with Cloud Run reads only, under a held lease", async () => {
    for (const generation of [2, 3]) {
      for (const afterStep of [null, "tasks-worker-invoker", "scheduler-worker-service", "api-service"]) {
        const world = at(generation, afterStep);
        const receipt = await read(world, afterStep);
        world.state.putObject(leaseKey(world.desired), { token: "ours", expiresAt: 2_000_000 });
        world.calls.length = 0;
        assert.equal(await verify(world, afterStep, receipt), true, `${generation} ${afterStep}`);
        assert.ok(world.calls.length > 0);
        assert.equal(hasObjectRead(world), false);
        assert.ok(world.calls.every(({ options }) => options.method === "GET"));
      }
    }
  });

  test("never reads state, even when it refuses", async () => {
    const world = at(2);
    const receipt = await read(world);
    rowOf(world, ids.api).status = "created";
    world.calls.length = 0;
    world.live.api.service.traffic.push({ ...world.live.api.service.traffic[0], tag: "c-extra", percent: 0 });
    assert.equal(await verify(world, null, receipt), false);
    assert.equal(hasObjectRead(world), false);
  });

  test("refuses a receipt that names other survivors or values", async () => {
    const world = at(2, "tasks-worker-service");
    const receipt = await read(world, "tasks-worker-service");
    const variants = [
      { ...receipt, identities: { ...receipt.identities, [ids["tasks-worker"]]: world.live["tasks-worker"].service.uid } },
      { ...receipt, identities: { ...receipt.identities, [ids.api]: "00000000-0000-4000-8000-000000000000" } },
      { ...receipt, grants: { ...receipt.grants, [invokers["scheduler-worker"]]: grantedEtag } },
      { ...receipt, grants: { ...receipt.grants, [invokers["tasks-worker"]]: grantedEtag } },
      { identities: receipt.identities },
    ];
    for (const [index, variant] of variants.entries()) {
      assert.equal(await verify(world, "tasks-worker-service", variant), false, String(index));
    }
  });

  test("refuses a receipt from another generation's history", async () => {
    const world = at(3);
    const receipt = await read(world);
    const expected = world.expected();
    expected.history.shift();
    assert.equal(await verify(world, null, receipt, { expected }), false);
  });
});

test("an updated service must keep its exact etag and creation time even after its invoker is retired", async () => {
  const step = "tasks-worker-invoker";
  const world = at(3, step);
  const receipt = await read(world, step);
  assert.ok(receipt && await verify(world, step, receipt));
  const service = world.live["tasks-worker"].service;
  for (const [field, value] of [["etag", '"another"'], ["createTime","2026-03-19T13:00:00Z"]]) {
    const original = service[field];
    service[field] = value;
    assert.equal(await verify(world, step, receipt), false);
    service[field] = original;
  }
  for(const field of ["etag","createTime","uid","generation"]){
    const stale=structuredClone(receipt);
    delete stale.pins["tasks-worker"][field];
    assert.equal(await verify(world, step, stale),false);
  }
  const extra=structuredClone(receipt);
  extra.pins.other=extra.pins["api"];
  assert.equal(await verify(world, step, extra),false);
});
