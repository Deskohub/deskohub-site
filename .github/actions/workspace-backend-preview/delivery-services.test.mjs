import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { readDeliveryServices, verifyLiveDeliveryServices } from "./delivery-services.mjs";
import {
  accessToken, accountsFor, deliverySandbox, desiredFor, emptyEtags, expectedFor, grantedEtag, leaseKey, location,
  now, readerFor, revisionsList, roles, rowKey, runApi, servicesList, sha, stack, storageApi, workers,
} from "./delivery-services.test-utils.mjs";
import { putServiceRow } from "./cloud-run.test-utils.mjs";
import { memberRow } from "./foundation-grants.test-utils.mjs";
import { serviceGrant } from "./service-grants.test-utils.mjs";

const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const ids = {
  api: "PreviewEnvironmentApi",
  "tasks-worker": "PreviewEnvironmentTasksWorker",
  "scheduler-worker": "PreviewEnvironmentSchedulerWorker",
};
const invokers = Object.fromEntries(Object.entries(ids).map(([role, id]) => [role, `${id}Invoker`]));
const frontendGrant = "PreviewEnvironmentFrontendInvoker";

// Spelled out from the delivery plan, independently of the reader.
const steps = [
  "tasks-worker-invoker", "scheduler-worker-invoker",
  "tasks-worker-service", "scheduler-worker-service", "api-service",
  "database-access", "database-secret", "settings-access", "settings-secret", "tasks-invocation",
  "api-account", "worker-account", "tasks-invoker-account", "scheduler-invoker-account", "frontend-invoker-account",
];
const survivors = (afterStep) => {
  const done = new Set(steps.slice(0, steps.indexOf(afterStep) + 1));
  const services = roles.filter((role) => !done.has(`${role}-service`));
  const grants = workers.filter((role) => services.includes(role) && !done.has(`${role}-invoker`));
  return { services, grants };
};

const deployed = (pr = 17, head = sha("a")) => {
  const world = deliverySandbox();
  const desired = desiredFor(pr);
  if (head !== desired.version.head_sha) throw new Error("fixture head");
  world.deploy(desired);
  return { world, desired };
};

const at = (afterStep, pr = 17) => {
  const fixture = deployed(pr);
  fixture.world.advanceThrough(fixture.desired, afterStep);
  return fixture;
};

const given = (overrides, key, fallback) => Object.hasOwn(overrides, key) ? overrides[key] : fallback();

const read = ({ world, desired }, afterStep, overrides = {}) => readDeliveryServices(
  given(overrides, "reader", () => readerFor(world, desired)),
  afterStep,
  given(overrides, "expected", () => expectedFor(desired)),
  given(overrides, "accounts", () => accountsFor(desired, afterStep)),
);

const verify = ({ world, desired }, afterStep, receipt, overrides = {}) => verifyLiveDeliveryServices(
  given(overrides, "reader", () => readerFor(world, desired)),
  afterStep,
  given(overrides, "expected", () => expectedFor(desired)),
  receipt,
);

const generationOf = (world, key) => world.state.objects.get(key)?.generation;
const liveOf = (world, desired, role) => world.live.get(desired.environment_id)[role];
const serviceUrl = (desired, role) => `${runApi}/${location}/services/${desired.resources.services[role]}`;
const listUrl = (base, collection) =>
  `${base}?${new URLSearchParams({ pageSize: "100", fields: `${collection}(name,labels),nextPageToken` })}`;
const objectList = (key) => `${storageApi}/b/${bucket}/o?${new URLSearchParams({
  prefix: key, maxResults: "10", fields: "items(name,generation),nextPageToken",
})}`;
const objectMedia = (key, generation) =>
  `${storageApi}/b/${bucket}/o/${encodeURIComponent(key)}?${new URLSearchParams({ alt: "media", generation })}`;

describe("readDeliveryServices", () => {
  test("before any delivery step reads three services, their three policies and five rows", async () => {
    const fixture = at(null);
    const { world, desired } = fixture;
    const receipt = await read(fixture, null);
    assert.deepEqual(receipt, {
      identities: Object.fromEntries(roles.map((role) => [ids[role], liveOf(world, desired, role).service.uid])),
      grants: {
        [invokers.api]: emptyEtags.api,
        [invokers["tasks-worker"]]: grantedEtag,
        [invokers["scheduler-worker"]]: grantedEtag,
      },
      generations: Object.fromEntries([...Object.values(ids), invokers["tasks-worker"], invokers["scheduler-worker"]]
        .map((id) => [id, generationOf(world, rowKey(desired, id))])),
    });
    assert.equal(Object.keys(receipt.generations).length, 5);
    assert.equal(Object.hasOwn(receipt.grants, frontendGrant), false);
  });

  test("after each step keeps exactly the surviving services, policies and rows", async () => {
    for (const afterStep of [null, ...steps]) {
      const fixture = at(afterStep);
      const { world, desired } = fixture;
      const { services, grants } = survivors(afterStep);
      const receipt = await read(fixture, afterStep);
      assert.deepEqual(receipt, {
        identities: Object.fromEntries(services.map((role) => [ids[role], liveOf(world, desired, role).service.uid])),
        grants: Object.fromEntries(services.map((role) => [
          invokers[role], grants.includes(role) ? grantedEtag : emptyEtags[role],
        ])),
        generations: Object.fromEntries([
          ...services.map((role) => ids[role]), ...grants.map((role) => invokers[role]),
        ].map((id) => [id, generationOf(world, rowKey(desired, id))])),
      }, String(afterStep));
      assert.equal(await verify(fixture, afterStep, receipt), true, String(afterStep));
    }
  });

  test("after the API service every map is empty", async () => {
    assert.deepEqual(await read(at("api-service"), "api-service"), { identities: {}, grants: {}, generations: {} });
  });

  test("sends exactly the bracketed state reads and the survivors' Cloud Run reads", async () => {
    const fixture = at("tasks-worker-service");
    const { world, desired } = fixture;
    assert.ok(await read(fixture, "tasks-worker-service"));
    const lease = leaseKey(desired);
    const present = [ids.api, ids["scheduler-worker"]].map((id) => rowKey(desired, id));
    const absent = [ids["tasks-worker"], ...Object.values(invokers)].map((id) => rowKey(desired, id));
    const urls = world.calls.map(({ url }) => url);
    assert.deepEqual([...new Set(urls)].sort(), [
      objectList(lease),
      ...[...present, ...absent].map(objectList),
      ...present.map((key) => objectMedia(key, generationOf(world, key))),
      ...["api", "tasks-worker", "scheduler-worker"].map((role) => serviceUrl(desired, role)),
      ...["api", "scheduler-worker"].flatMap((role) => [
        `${serviceUrl(desired, role)}/revisions/${desired.resources.services[role]}-${desired.version.revision_tag}`,
        `${serviceUrl(desired, role)}:getIamPolicy?options.requestedPolicyVersion=3`,
      ]),
      listUrl(servicesList, "services"),
      listUrl(revisionsList, "revisions"),
    ].sort());
    // Both lease sightings bracket every other read, and every row is listed twice.
    assert.equal(urls[0], objectList(lease));
    assert.equal(urls.at(-1), objectList(lease));
    for (const key of [...present, ...absent]) assert.equal(urls.filter((url) => url === objectList(key)).length, 2);
    for (const { options } of world.calls) {
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      assert.equal(options.redirect, "error");
    }
  });

  test("reads only its own stage and never another authority", async () => {
    const fixture = at(null);
    assert.ok(await read(fixture, null));
    for (const { url } of fixture.world.calls) {
      const { origin, pathname, search } = new URL(url);
      assert.ok(["https://storage.googleapis.com", "https://run.googleapis.com"].includes(origin), url);
      if (origin === "https://storage.googleapis.com") {
        assert.ok(decodeURIComponent(pathname + search).includes(`${stack}/${fixture.desired.environment_id}/`), url);
        assert.ok(!url.includes(frontendGrant) && !url.includes("DatabaseSecret") && !url.includes("Account"), url);
      }
      assert.ok(!url.includes(":setIamPolicy") && !url.includes("secretmanager"), url);
    }
  });

  test("ignores rows of other delivery authorities, at any step", async () => {
    const fixture = at(null);
    const { world, desired } = fixture;
    const before = await read(fixture, null);
    world.state.objects.delete(rowKey(desired, "PreviewEnvironmentDatabaseSecret"));
    world.state.putObject(rowKey(desired, frontendGrant), { stub: true });
    assert.deepEqual(await read(fixture, null), before);
  });

  test("a same-head sibling PR at another step changes nothing", async () => {
    const fixture = at("scheduler-worker-invoker");
    const sibling = desiredFor(18);
    assert.equal(sibling.version.head_sha, fixture.desired.version.head_sha);
    fixture.world.deploy(sibling);
    const receipt = await read(fixture, "scheduler-worker-invoker");
    assert.ok(receipt);
    assert.ok(!fixture.world.calls.some(({ url }) => url.includes(sibling.environment_id)));
    fixture.world.advanceThrough(sibling, "api-service");
    assert.deepEqual(await read(fixture, "scheduler-worker-invoker"), receipt);
    // The sibling's own stage reads only as itself.
    assert.deepEqual(await readDeliveryServices(
      readerFor(fixture.world, sibling), "api-service", expectedFor(sibling), accountsFor(sibling, "api-service"),
    ), { identities: {}, grants: {}, generations: {} });
  });

  test("refuses any afterStep but null or a canonical step ID", async () => {
    const fixture = at(null);
    for (const afterStep of [
      undefined, "", "registry", "managed-registry", "Tasks-worker-invoker", "tasks-worker-invoker ", 0,
      new String("api-service"), { id: "api-service" }, ["api-service"], false,
    ]) {
      assert.equal(await read(fixture, afterStep, { accounts: accountsFor(fixture.desired) }), undefined, String(afterStep));
      assert.equal(await verify(fixture, afterStep, { identities: {}, grants: {} }), false, String(afterStep));
    }
    assert.equal(fixture.world.calls.length, 0);
  });

  test("refuses a reader that is not exactly the reader options", async () => {
    const fixture = at(null);
    const { world, desired } = fixture;
    const base = readerFor(world, desired);
    const getter = { ...base };
    Object.defineProperty(getter, "request", { get: () => world.request, enumerable: true });
    for (const reader of [
      undefined, null, { ...base, extra: 1 }, { ...base, now: 5 }, { ...base, accessToken: "bad token" },
      { ...base, desired: { ...desired, environment_id: "wp-other" } }, getter, Object.assign(Object.create({ x: 1 }), base),
    ]) {
      assert.equal(await read(fixture, null, { reader }), undefined);
      assert.equal(await verify(fixture, null, { identities: {}, grants: {} }, { reader }), false);
    }
    assert.equal(world.calls.length, 0);
    const { now: _, ...withoutNow } = base;
    assert.ok(await read(fixture, null, { reader: withoutNow }));
  });

  test("refuses expectations the services are not bound to", async () => {
    const fixture = at(null);
    const { desired } = fixture;
    const edits = [
      (expected) => { expected.rollout.deployment_id = "dpl_other"; },
      (expected) => { expected.rollout.database_branch_id = "br-other"; },
      (expected) => { expected.rollout.image_digest = `sha256:${"e".repeat(64)}`; expected.rollout.image = `${desired.resources.image_repository}@sha256:${"e".repeat(64)}`; },
      (expected) => { expected.rollout.image = `${desired.resources.image_repository}@sha256:${"e".repeat(64)}`; },
      (expected) => { expected.rollout.head_sha = sha("c"); },
      (expected) => { expected.rollout.environment_id = desiredFor(18).environment_id; },
      (expected) => { expected.writerEndpoint = "c".repeat(64); },
      (expected) => { expected.writerEndpoint = undefined; },
      (expected) => { expected.callbackOriginDigest = undefined; },
      (expected) => { expected.callbackOriginDigest = "0".repeat(64); },
      (expected) => { delete expected.rollout; },
    ];
    for (const edit of edits) {
      const expected = expectedFor(desired);
      edit(expected);
      assert.equal(await read(fixture, null, { expected }), undefined, String(edit));
    }
  });

  test("refuses accounts other than exactly the present ones with the recorded runtime", async () => {
    const fixture = at("api-account");
    const { desired } = fixture;
    assert.ok(await read(fixture, "api-account"));
    const all = accountsFor(desired);
    const present = accountsFor(desired, "api-account");
    const { worker: _, ...missing } = present;
    for (const accounts of [all, missing, { ...present, extra: present.worker }, undefined,
      { ...present, worker: { ...present.worker, uniqueId: "x" } },
      { ...present, worker: { ...present.worker, extra: 1 } }]) {
      assert.equal(await read(fixture, "api-account", { accounts }), undefined);
    }
    const early = at(null);
    const accounts = accountsFor(early.desired);
    accounts.worker.uniqueId = "999999999999";
    assert.equal(await read(early, null, { accounts }), undefined);
  });

  const refusals = {
    "a service past its first generation": (world, desired) => {
      Object.assign(liveOf(world, desired, "api").service, { generation: "2", observedGeneration: "2" });
    },
    "a database secret version other than the first": (world, desired) => {
      const env = liveOf(world, desired, "tasks-worker").revision.containers[0].env;
      env.find((item) => item.name === "DATABASE_URL").valueSource.secretKeyRef.version = "2";
    },
    "a reconciling service": (world, desired) => {
      liveOf(world, desired, "scheduler-worker").service.reconciling = true;
    },
    "a revision bound to another deployment": (world, desired) => {
      const env = liveOf(world, desired, "api").revision.containers[0].env;
      env.find((item) => item.name === "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = "dpl_other";
    },
    "a worker bound to another callback": (world, desired) => {
      const env = liveOf(world, desired, "tasks-worker").revision.containers[0].env;
      env.find((item) => item.name === "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256").value = "a".repeat(64);
    },
    "a revision bound to another writer": (world, desired) => {
      const env = liveOf(world, desired, "api").revision.containers[0].env;
      env.find((item) => item.name === "WORKSPACE_PREVIEW_DATABASE_ENDPOINT").value = "c".repeat(64);
    },
    "a revision running as another account": (world, desired) => {
      liveOf(world, desired, "tasks-worker").revision.serviceAccount = desired.resources.service_accounts.api;
    },
    "a foreign invoker on the closed API": (world, desired) => {
      liveOf(world, desired, "api").policy.bindings = [{
        role: "roles/run.invoker", members: [`serviceAccount:${desired.resources.service_accounts["frontend-invoker"]}`],
      }];
    },
    "another role on the closed API": (world, desired) => {
      liveOf(world, desired, "api").policy.bindings = [{ role: "roles/run.viewer", members: ["user:someone@example.com"] }];
    },
    "a second member on a worker": (world, desired) => {
      liveOf(world, desired, "tasks-worker").policy.bindings[0].members.push(
        `serviceAccount:${desired.resources.service_accounts["frontend-invoker"]}`);
    },
    "a conditional worker grant": (world, desired) => {
      liveOf(world, desired, "tasks-worker").policy.bindings[0].condition = { expression: "true" };
    },
    "a public worker": (world, desired) => {
      liveOf(world, desired, "scheduler-worker").policy.bindings[0].members.push("allUsers");
    },
    "a version 0 empty policy": (world, desired) => {
      liveOf(world, desired, "api").policy.version = 0;
    },
    "a missing worker grant row": (world, desired) => {
      world.state.objects.delete(rowKey(desired, invokers["tasks-worker"]));
    },
    "a foreign worker grant row": (world, desired) => {
      world.state.putObject(rowKey(desired, invokers["tasks-worker"]),
        memberRow(invokers["tasks-worker"], serviceGrant(desired, "tasks-worker", "scheduler-invoker")));
    },
    "an API invoker row": (world, desired) => {
      world.state.putObject(rowKey(desired, invokers.api), memberRow(invokers.api, serviceGrant(desired, "api")));
    },
    "a missing service row": (world, desired) => {
      world.state.objects.delete(rowKey(desired, ids.api));
    },
    "an unsettled service row": (world, desired) => {
      world.state.objects.get(rowKey(desired, ids.api)).body.status = "updating";
    },
    "a service row recording another runtime": (world, desired) => {
      world.state.objects.get(rowKey(desired, ids["tasks-worker"])).body.attr.serviceAccountUniqueId = "777";
    },
    "a service row of a recreated service": (world, desired) => {
      world.state.objects.get(rowKey(desired, ids.api)).body.attr.uid = "00000000-0000-4000-8000-000000000000";
    },
    "a busy lease": (world, desired) => {
      world.state.putObject(leaseKey(desired), { token: "run-1", expiresAt: now() + 60_000 });
    },
    "a migrated lease": (world, desired) => {
      world.state.putObject(leaseKey(desired), { token: "migrated:dynamodb", expiresAt: 0 });
    },
    "an extra service of the PR": (world, desired) => {
      const service = structuredClone(liveOf(world, desired, "api").service);
      service.name = `${location}/services/${desired.environment_id}-extra`;
      world.run.resources.set(service.name, service);
    },
    "a regional list Google refuses": (world) => {
      world.override = (url) => url.href.startsWith(`${revisionsList}?`) ? Response.json({}, { status: 403 }) : undefined;
    },
  };

  for (const [name, edit] of Object.entries(refusals)) {
    test(`refuses ${name}`, async () => {
      const fixture = at(null);
      const receipt = await read(fixture, null);
      assert.ok(receipt);
      edit(fixture.world, fixture.desired);
      assert.equal(await read(fixture, null), undefined);
    });
  }

  test("an idle lease from an earlier run does not block", async () => {
    const fixture = at(null);
    fixture.world.state.putObject(leaseKey(fixture.desired), { token: "run-0", expiresAt: now() - 1 });
    assert.ok(await read(fixture, null));
  });

  test("refuses a worker whose grant row is gone but whose policy still grants", async () => {
    const fixture = at(null);
    const { world, desired } = fixture;
    world.state.objects.delete(rowKey(desired, invokers["tasks-worker"]));
    assert.equal(await read(fixture, "tasks-worker-invoker"), undefined);
  });

  test("refuses a stale grant row whose policy is already empty", async () => {
    const fixture = at("tasks-worker-invoker");
    const { world, desired } = fixture;
    world.state.putObject(rowKey(desired, invokers["tasks-worker"]),
      memberRow(invokers["tasks-worker"], serviceGrant(desired, "tasks-worker")));
    assert.equal(await read(fixture, "tasks-worker-invoker"), undefined);
  });

  test("refuses a state that is one step behind or ahead of afterStep", async () => {
    for (let index = 0; index < 5; index += 1) {
      const fixture = at(index === 0 ? null : steps[index - 1]);
      assert.equal(await read(fixture, steps[index]), undefined, steps[index]);
      const ahead = at(steps[index]);
      assert.equal(await read(ahead, index === 0 ? null : steps[index - 1], {
        accounts: accountsFor(ahead.desired, index === 0 ? null : steps[index - 1]),
      }), undefined, steps[index]);
    }
  });

  test("refuses a departed service whose row is gone but which still serves", async () => {
    const fixture = at("tasks-worker-service");
    const { world, desired } = fixture;
    world.deploy(desired);
    world.advanceThrough(desired, "scheduler-worker-invoker");
    world.state.objects.delete(rowKey(desired, ids["tasks-worker"]));
    assert.equal(await read(fixture, "tasks-worker-service"), undefined);
  });

  test("refuses a departed service row that remains", async () => {
    const fixture = at("api-service");
    const { world, desired } = fixture;
    world.state.putObject(rowKey(desired, ids.api), { stub: true });
    assert.equal(await read(fixture, "api-service"), undefined);
  });

  test("never reads a refused or failed service read as gone", async () => {
    for (const status of [403, 401, 500]) {
      const fixture = at("api-service");
      fixture.world.override = (url) => url.href === serviceUrl(fixture.desired, "api")
        ? Response.json({ error: { code: status, status: "PERMISSION_DENIED" } }, { status })
        : undefined;
      assert.equal(await read(fixture, "api-service"), undefined, String(status));
      assert.equal(await verify(fixture, "api-service", { identities: {}, grants: {} }), false, String(status));
    }
    const fixture = at("api-service");
    fixture.world.override = (url) => url.href === serviceUrl(fixture.desired, "api")
      ? Response.json({ error: { code: 404 } }, { status: 404 })
      : undefined;
    assert.equal(await read(fixture, "api-service"), undefined);
  });

  test("refuses a departed service's lingering revision", async () => {
    const fixture = at("api-service");
    const { world, desired } = fixture;
    const { revision } = liveOf(world, desired, "api");
    world.run.resources.set(revision.name, revision);
    assert.equal(await read(fixture, "api-service"), undefined);
    assert.equal(await verify(fixture, "api-service", { identities: {}, grants: {} }), false);
  });

  const changes = {
    "a lease taken during the reads": (world, desired) => {
      world.state.putObject(leaseKey(desired), { token: "run-2", expiresAt: now() + 60_000 });
    },
    "a service row rewritten during the reads": (world, desired) => world.putRow(desired, "api"),
    "a grant row rewritten during the reads": (world, desired) => {
      world.state.putObject(rowKey(desired, invokers["scheduler-worker"]),
        memberRow(invokers["scheduler-worker"], serviceGrant(desired, "scheduler-worker")));
    },
    "a removed row appearing during the reads": (world, desired) => {
      world.state.putObject(rowKey(desired, invokers.api), memberRow(invokers.api, serviceGrant(desired, "api")));
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    test(`refuses ${name}`, async () => {
      const fixture = at(null);
      const { world, desired } = fixture;
      let fired = false;
      world.hooks.push((url) => {
        if (!fired && url.href === listUrl(servicesList, "services")) {
          fired = true;
          change(world, desired);
        }
      });
      assert.equal(await read(fixture, null), undefined);
      assert.equal(fired, true);
    });
  }

  test("refuses two services with one uid", async () => {
    const fixture = at(null);
    const { world, desired } = fixture;
    const uid = liveOf(world, desired, "api").service.uid;
    liveOf(world, desired, "tasks-worker").service.uid = uid;
    putServiceRow(world.state, desired, ids["tasks-worker"], liveOf(world, desired, "tasks-worker"), {
      serviceId: desired.resources.services["tasks-worker"], location: desired.resources.region, invokerIamDisabled: false,
    });
    assert.equal(await read(fixture, null), undefined);
  });

  test("never throws on a transport that throws", async () => {
    const fixture = at(null);
    fixture.world.override = () => { throw new Error(`boom ${accessToken}`); };
    assert.equal(await read(fixture, null), undefined);
    assert.equal(await verify(fixture, null, { identities: {}, grants: {} }), false);
  });
});

describe("verifyLiveDeliveryServices", () => {
  test("matches the receipt with Cloud Run reads only, under a held lease", async () => {
    for (const afterStep of [null, "scheduler-worker-invoker", "tasks-worker-service", "api-service", "frontend-invoker-account"]) {
      const fixture = at(afterStep);
      const { world, desired } = fixture;
      const receipt = await read(fixture, afterStep);
      world.state.putObject(leaseKey(desired), { token: "ours", expiresAt: now() + 60_000 });
      world.calls.length = 0;
      assert.equal(await verify(fixture, afterStep, receipt), true, String(afterStep));
      assert.ok(world.calls.length > 0);
      assert.ok(world.calls.every(({ url, options }) =>
        new URL(url).origin === "https://run.googleapis.com" && options.method === "GET"), String(afterStep));
    }
  });

  test("sends exactly the survivors' reads, the departed services' reads and both lists", async () => {
    const fixture = at("scheduler-worker-service");
    const { world, desired } = fixture;
    const receipt = await read(fixture, "scheduler-worker-service");
    world.calls.length = 0;
    assert.equal(await verify(fixture, "scheduler-worker-service", receipt), true);
    assert.deepEqual([...new Set(world.calls.map(({ url }) => url))].sort(), [
      ...roles.map((role) => serviceUrl(desired, role)),
      `${serviceUrl(desired, "api")}/revisions/${desired.resources.services.api}-${desired.version.revision_tag}`,
      `${serviceUrl(desired, "api")}:getIamPolicy?options.requestedPolicyVersion=3`,
      listUrl(servicesList, "services"),
      listUrl(revisionsList, "revisions"),
    ].sort());
  });

  test("ignores the frontend grant and generations in the receipt", async () => {
    const fixture = at(null);
    const receipt = await read(fixture, null);
    assert.equal(await verify(fixture, null, {
      ...receipt, grants: { ...receipt.grants, [frontendGrant]: "BwYh3Q4qL8E=" }, generations: {},
    }), true);
  });

  test("refuses a receipt that names other survivors or values", async () => {
    const fixture = at("tasks-worker-invoker");
    const { desired } = fixture;
    const receipt = await read(fixture, "tasks-worker-invoker");
    const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([each]) => each !== key));
    for (const bad of [
      undefined, {}, { ...receipt, identities: without(receipt.identities, ids.api) },
      { ...receipt, identities: { ...receipt.identities, [ids.api]: "00000000-0000-4000-8000-000000000000" } },
      { ...receipt, identities: { ...receipt.identities, Other: "x" } },
      { ...receipt, grants: without(receipt.grants, invokers["tasks-worker"]) },
      { ...receipt, grants: { ...receipt.grants, [invokers["tasks-worker"]]: grantedEtag } },
      { ...receipt, grants: { ...receipt.grants, [invokers["scheduler-worker"]]: emptyEtags["scheduler-worker"] } },
    ]) {
      assert.equal(await verify(fixture, "tasks-worker-invoker", bad), false);
    }
    const later = at("tasks-worker-service");
    const laterReceipt = await read(later, "tasks-worker-service");
    assert.equal(await verify(later, "tasks-worker-service", {
      ...laterReceipt, grants: { ...laterReceipt.grants, [invokers["tasks-worker"]]: emptyEtags["tasks-worker"] },
    }), false);
    assert.equal(await verify(fixture, "tasks-worker-service", receipt), false);
    assert.equal(desired.environment_id, fixture.desired.environment_id);
  });

  test("refuses live drift after the read", async () => {
    const drifts = [
      (world, desired) => { liveOf(world, desired, "api").policy.etag = "BwYh3Q8uP2E="; },
      (world, desired) => { liveOf(world, desired, "tasks-worker").policy.bindings = []; },
      (world, desired) => { liveOf(world, desired, "scheduler-worker").service.uid = "00000000-0000-4000-8000-000000000000"; },
      (world, desired) => { Object.assign(liveOf(world, desired, "api").service, { generation: "2", observedGeneration: "2" }); },
      (world, desired) => { world.removeService(desired, "api"); },
      (world, desired) => {
        const env = liveOf(world, desired, "api").revision.containers[0].env;
        env.find((item) => item.name === "WORKSPACE_PREVIEW_NEON_BRANCH_ID").value = "br-other";
      },
    ];
    for (const drift of drifts) {
      const fixture = at(null);
      const receipt = await read(fixture, null);
      drift(fixture.world, fixture.desired);
      assert.equal(await verify(fixture, null, receipt), false, String(drift));
    }
  });

  test("refuses a departed service that is back", async () => {
    const fixture = at("tasks-worker-service");
    const { world, desired } = fixture;
    const receipt = await read(fixture, "tasks-worker-service");
    const { service } = liveOf(world, desired, "tasks-worker");
    world.run.resources.set(service.name, service);
    assert.equal(await verify(fixture, "tasks-worker-service", receipt), false);
  });

  test("refuses expectations the services are not bound to", async () => {
    const fixture = at(null);
    const receipt = await read(fixture, null);
    const expected = expectedFor(fixture.desired);
    expected.rollout.deployment_id = "dpl_other";
    assert.equal(await verify(fixture, null, receipt, { expected }), false);
  });
});
