import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  previewAccountLogicalIds,
  previewDeliverySteps,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readDeliveryFoundation, verifyLiveDeliveryFoundation } from "./delivery-foundation.mjs";
import { createdFor, deliverySandbox, policyEtags } from "./delivery-foundation.test-utils.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { bucket, desiredFor } from "./queue.test-utils.mjs";

const desired = desiredFor(12);
const sibling = desiredFor(123);
const project = "deskohub-workspace-sandbox";
const accounts = desired.resources.service_accounts;
const key = (id, target = desired) => previewStateKey(target.environment_id, id);

// Spelled out independently of the step declaration.
const ids = {
  api: "PreviewEnvironmentAccountApi",
  worker: "PreviewEnvironmentAccountWorker",
  "frontend-invoker": "PreviewEnvironmentAccountFrontendInvoker",
  "tasks-invoker": "PreviewEnvironmentAccountTasksInvoker",
  "scheduler-invoker": "PreviewEnvironmentAccountSchedulerInvoker",
  secret: "PreviewEnvironmentDatabaseSecret",
  accessorApi: "PreviewEnvironmentDatabaseSecretAccessorApi",
  accessorWorker: "PreviewEnvironmentDatabaseSecretAccessorWorker",
  tokenCreator: "PreviewEnvironmentTasksInvokerTokenCreator",
  actAsApi: "PreviewEnvironmentTasksInvokerActAsApi",
  actAsWorker: "PreviewEnvironmentTasksInvokerActAsWorker",
};
const roles = ["api", "worker", "frontend-invoker", "tasks-invoker", "scheduler-invoker"];
const accessors = [ids.accessorApi, ids.accessorWorker];
const invocation = [ids.tokenCreator, ids.actAsApi, ids.actAsWorker];
const everything = [...roles.map((role) => ids[role]), ids.secret, ...accessors, ...invocation];
const without = (list, removed) => list.filter((id) => !removed.includes(id));
const afterAccess = without(everything, accessors);
const afterSecret = without(afterAccess, [ids.secret]);
const afterInvocation = without(afterSecret, invocation);

/** `[afterStep, surviving rows, retired roles]` for every point of the teardown. */
const points = [
  [null, everything, []],
  ["tasks-worker-invoker", everything, []],
  ["scheduler-worker-invoker", everything, []],
  ["tasks-worker-service", everything, []],
  ["scheduler-worker-service", everything, []],
  ["api-service", everything, []],
  ["database-access", afterAccess, []],
  ["database-secret", afterSecret, []],
  ["tasks-invocation", afterInvocation, []],
  ["api-account", without(afterInvocation, [ids.api]), ["api"]],
  ["worker-account", without(afterInvocation, [ids.api, ids.worker]), ["api", "worker"]],
  ["tasks-invoker-account", [ids["frontend-invoker"], ids["scheduler-invoker"]], ["api", "worker", "tasks-invoker"]],
  ["scheduler-invoker-account", [ids["frontend-invoker"]], ["api", "worker", "tasks-invoker", "scheduler-invoker"]],
  ["frontend-invoker-account", [], roles],
];
const stepIndex = (afterStep) => afterStep === null ? 0 : previewDeliverySteps.findIndex(({ id }) => id === afterStep) + 1;
const secretSurvives = (afterStep) => stepIndex(afterStep) < stepIndex("database-secret");
const createdAt = (target, afterStep) => secretSurvives(afterStep) ? createdFor(target) : undefined;

/** A world where both PRs at the same head reached `afterStep`. */
const worldAt = (afterStep, siblingStep = afterStep) => {
  const world = deliverySandbox([desired, sibling]);
  const own = world.retire(desired, afterStep);
  const other = world.retire(sibling, siblingStep);
  return { ...world, own, other };
};

const read = (world, afterStep, target = world.own) =>
  readDeliveryFoundation(target.options, afterStep, createdAt(target.desired, afterStep));

// Exact provider URLs, rebuilt by hand.
const storage = `https://storage.googleapis.com/storage/v1/b/${bucket}/o`;
const listing = (name) => `GET ${storage}?${new URLSearchParams({ prefix: name, maxResults: "10", fields: "items(name,generation),nextPageToken" })}`;
const media = (name, generation) => `GET ${storage}/${encodeURIComponent(name)}?alt=media&generation=${generation}`;
const iam = `https://iam.googleapis.com/v1/projects/${project}/serviceAccounts`;
const secretUrl = `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${desired.environment_id}-database`;

const liveUrls = (afterStep, retired) => {
  const kept = roles.filter((role) => !retired.includes(role));
  const urls = [
    `GET ${iam}?pageSize=100&fields=accounts%28name%2Cemail%2CprojectId%29%2CnextPageToken`,
    `GET https://secretmanager.googleapis.com/v1/projects/${project}/secrets?pageSize=100&fields=secrets%28name%29%2CnextPageToken`,
    ...roles.map((role) => `GET ${iam}/${encodeURIComponent(accounts[role])}`),
    ...kept.map((role) => `POST ${iam}/${encodeURIComponent(accounts[role])}:getIamPolicy?options.requestedPolicyVersion=3`),
    `GET ${secretUrl}`,
  ];
  if (secretSurvives(afterStep)) {
    urls.push(`GET ${secretUrl}:getIamPolicy?options.requestedPolicyVersion=3`, `GET ${secretUrl}/versions?pageSize=2`, `GET ${secretUrl}/versions/1`);
  }
  return urls;
};

const stateUrls = (world, afterStep, surviving) => {
  const removed = previewDeliverySteps.slice(0, stepIndex(afterStep)).flatMap(({ rows }) => rows.map(({ logicalId }) => logicalId));
  return [
    listing(key("__lease__")),
    ...[...surviving, ...removed].map((id) => listing(key(id))),
    ...surviving.map((id) => media(key(id), world.queues.objects.get(key(id)).generation)),
  ];
};

const requested = (world) => new Set(world.calls.map(({ url, method }) => `${method ?? "GET"} ${url}`));

const expectedPolicies = (afterStep, retired) => Object.fromEntries(roles.filter((role) => !retired.includes(role)).map((role) => [
  role, role === "tasks-invoker" && stepIndex(afterStep) >= stepIndex("tasks-invocation") ? policyEtags.invocationRetired : policyEtags.account,
]));

describe("delivery foundation at every teardown point", () => {
  for (const [afterStep, surviving, retired] of points) {
    test(`after ${afterStep ?? "the drain"}: exact rows, accounts, policies and secret`, async () => {
      const world = worldAt(afterStep);
      const evidence = await read(world, afterStep);
      assert.ok(evidence);
      const generations = Object.fromEntries(surviving.map((id) => [id, world.queues.objects.get(key(id)).generation]));
      const expected = {
        generations,
        accounts: Object.fromEntries(roles.filter((role) => !retired.includes(role)).map((role) => [role, {
          generation: generations[ids[role]],
          uniqueId: world.accounts.get(`projects/${project}/serviceAccounts/${accounts[role]}`).live.uniqueId,
        }])),
        accountPolicies: expectedPolicies(afterStep, retired),
        queuePolicies: {},
      };
      if (secretSurvives(afterStep)) {
        const { live } = world.own.deployment.secret;
        expected.database = { generation: generations[ids.secret], createTime: live.createTime, etag: live.etag };
        expected.access = stepIndex(afterStep) >= stepIndex("database-access") ? policyEtags.accessRetired : policyEtags.access;
      }
      assert.deepEqual(evidence, expected);
      assert.deepEqual(Object.keys(evidence).sort(), Object.keys(expected).sort());

      assert.deepEqual(requested(world), new Set([...stateUrls(world, afterStep, surviving), ...liveUrls(afterStep, retired)]));
      for (const { init } of world.calls) assert.equal(init.redirect, "error");
      const text = JSON.stringify(evidence);
      for (const value of [desired.environment_id, world.own.options.accessToken, "serviceAccount:", "@", "projects/"]) {
        assert.ok(!text.includes(value));
      }

      // A held lease cannot change the live verdict, and nothing reads state.
      world.queues.putObject(key("__lease__"), { token: "ours", expiresAt: Number.MAX_SAFE_INTEGER });
      world.calls.length = 0;
      const created = createdAt(desired, afterStep);
      assert.equal(await verifyLiveDeliveryFoundation(world.own.options, afterStep, created, evidence), true);
      assert.deepEqual(requested(world), new Set(liveUrls(afterStep, retired)));
      assert.equal(await readDeliveryFoundation(world.own.options, afterStep, created), undefined);
    });
  }

  test("the sibling at the same head is read on its own, at another step", async () => {
    const world = worldAt("tasks-invocation", null);
    const [one, two] = await Promise.all([read(world, "tasks-invocation"), read(world, null, world.other)]);
    assert.ok(one);
    assert.ok(two);
    assert.equal(Object.keys(one.generations).length, 5);
    assert.equal(Object.keys(two.generations).length, everything.length);
    assert.equal(await read(world, null), undefined);
    assert.equal(await read(world, "tasks-invocation", world.other), undefined);
  });
});

describe("refused input", () => {
  test("only null or a canonical step ID, an exact reader and the version its step allows", async () => {
    const world = worldAt("database-access");
    const created = createdFor(desired);
    const { options } = world.own;
    for (const afterStep of [undefined, "", "registry", "frontend-invoker", "DATABASE-ACCESS", new String("database-access"),
      ["database-access"], previewDeliverySteps[6], 6, Symbol("database-access")]) {
      assert.equal(await readDeliveryFoundation(options, afterStep, created), undefined);
      assert.equal(await verifyLiveDeliveryFoundation(options, afterStep, created, {}), false);
    }
    const getter = { version: "1", etag: created.etag };
    Object.defineProperty(getter, "createTime", { enumerable: true, get: () => created.createTime });
    for (const value of [undefined, null, { ...created, version: 1 }, { ...created, extra: true }, getter,
      { ...created, createTime: "yesterday" }, Object.assign(Object.create({ inherited: true }), created)]) {
      assert.equal(await readDeliveryFoundation(options, "database-access", value), undefined);
    }
    for (const reader of [undefined, { ...options, extra: 1 }, { ...options, desired: sibling.resources },
      { ...options, accessToken: "" }, { ...options, request: undefined }, { ...options, now: 5 }]) {
      assert.equal(await readDeliveryFoundation(reader, "database-access", created), undefined);
    }
    assert.equal(world.calls.length, 0);

    const later = worldAt("database-secret");
    assert.equal(await readDeliveryFoundation(later.own.options, "database-secret", createdFor(desired)), undefined);
    assert.equal(await readDeliveryFoundation(later.own.options, "database-secret", null), undefined);
    assert.equal(later.calls.length, 0);
    assert.ok(await readDeliveryFoundation(later.own.options, "database-secret", undefined));
  });

  test("a step that has not happened yet, or one already past, does not match", async () => {
    const world = worldAt("database-access");
    for (const afterStep of [null, "api-service", "database-secret", "tasks-invocation"]) {
      assert.equal(await read(world, afterStep), undefined);
    }
  });
});

const owned = (world, role) => world.accounts.get(`projects/${project}/serviceAccounts/${accounts[role]}`);
const foreign = "serviceAccount:outsider@example.iam.gserviceaccount.com";

describe("drift", () => {
  for (const [label, afterStep, change] of [
    ["a stale accessor row after database-access", "database-access", (world) => {
      world.queues.putObject(key(ids.accessorApi), {});
    }],
    ["a stale service row after its step", "api-service", (world) => {
      world.queues.putObject(key(previewServiceLogicalIds.api), {});
    }],
    ["a stale account row after its account was deleted", "api-account", (world) => {
      world.queues.putObject(key(ids.api), {});
    }],
    ["a missing surviving grant row", null, (world) => world.queues.objects.delete(key(ids.tokenCreator))],
    ["an adopted surviving row", null, (world) => { world.queues.objects.get(key(ids.actAsApi)).body.adopting = true; }],
    ["an interrupted surviving row", "database-access", (world) => {
      world.queues.objects.get(key(ids.secret)).body.status = "deleting";
    }],
    ["a foreign grant row", null, (world) => {
      world.queues.objects.get(key(ids.actAsWorker)).body.attr.member = foreign;
    }],
    ["an idle lease that is still held", null, (world) => {
      world.queues.putObject(key("__lease__"), { token: "other", expiresAt: Number.MAX_SAFE_INTEGER });
    }],
    ["a stale accessor on the secret", "database-access", (world) => {
      world.own.deployment.accessPolicy.bindings = [{ role: "roles/secretmanager.secretAccessor", members: ["serviceAccount:" + accounts.api] }];
    }],
    ["a missing accessor on the secret", null, (world) => world.own.deployment.accessPolicy.bindings[0].members.pop()],
    ["a foreign accessor on the secret", null, (world) => world.own.deployment.accessPolicy.bindings[0].members.push(foreign)],
    ["a version-zero empty secret policy", "database-access", (world) => { world.own.deployment.accessPolicy.version = 0; }],
    ["a stale act-as grant on the tasks invoker", "tasks-invocation", (world) => {
      world.queues.invokerPolicies.get(accounts["tasks-invoker"]).bindings = [{ role: "roles/iam.serviceAccountUser", members: ["serviceAccount:" + accounts.api] }];
    }],
    ["a missing token creator on the tasks invoker", null, (world) => {
      world.queues.invokerPolicies.get(accounts["tasks-invoker"]).bindings.pop();
    }],
    ["a conditional grant on the tasks invoker", null, (world) => {
      world.queues.invokerPolicies.get(accounts["tasks-invoker"]).bindings[1].condition = { expression: "true" };
    }],
    ["a foreign grant on a surviving account", "api-account", (world) => {
      world.queues.invokerPolicies.set(accounts.worker, { etag: "AgME", bindings: [{ role: "roles/iam.serviceAccountUser", members: [foreign] }] });
    }],
    ["an adopted frontend grant on its account", null, (world) => {
      world.queues.invokerPolicies.set(accounts["frontend-invoker"], { etag: "AgME", bindings: [{ role: "roles/iam.workloadIdentityUser", members: [foreign] }] });
    }],
    ["a retired account still live", "api-account", (world) => {
      world.accounts.set(`projects/${project}/serviceAccounts/${accounts.api}`, world.own.retiredApi);
    }],
    ["a retired secret still live", "database-secret", (world) => {
      world.secrets.set(world.own.deployment.secret.live.name, world.own.retiredSecret);
    }],
    ["an extra PR account", "frontend-invoker-account", (world) => {
      const email = `${desired.environment_id}-extra@${project}.iam.gserviceaccount.com`;
      const name = `projects/${project}/serviceAccounts/${email}`;
      world.accounts.set(name, { live: { name, projectId: project, email } });
    }],
    ["an extra PR secret", "database-secret", (world) => {
      world.secrets.set(`projects/${project}/secrets/${desired.environment_id}-extra`, {});
    }],
    ["a recreated account", "database-secret", (world) => { owned(world, "worker").live.uniqueId = "109999999999999999999"; }],
    ["a recreated secret", null, (world) => { world.own.deployment.secret.live.createTime = "2026-12-16T00:00:00Z"; }],
    ["a second secret version", "api-service", (world) => {
      const version = world.own.version;
      world.hooks.push((url) => url.href.startsWith(`${secretUrl}/versions?`)
        ? Response.json({ versions: [{ ...version, name: version.name.replace(/1$/, "2") }, version] }) : undefined);
    }],
    ["changed version metadata", "database-access", (world) => { world.own.version.etag = '"version-two"'; }],
    ["a disabled account", "tasks-invocation", (world) => { owned(world, "tasks-invoker").live.disabled = true; }],
  ]) {
    test(`refuses ${label}, and the sibling still reads`, async () => {
      const world = worldAt(afterStep);
      world.own.retiredApi = owned(world, "api") ?? { live: { ...worldAt(null).accounts.get(`projects/${project}/serviceAccounts/${accounts.api}`).live } };
      world.own.retiredSecret = { secret: { live: structuredClone(world.own.deployment.secret.live) }, accessPolicy: { etag: "BwY=" } };
      const before = await read(world, afterStep);
      assert.ok(before);
      change(world);
      assert.equal(await read(world, afterStep), undefined);
      assert.equal(await verifyLiveDeliveryFoundation(world.own.options, afterStep, createdAt(desired, afterStep), before),
        /row|lease/.test(label) ? true : false);
      assert.ok(await read(world, afterStep, world.other));
    });
  }

  test("the retired secret carries no version or policy after its step", async () => {
    const world = worldAt("database-secret");
    const evidence = await read(world, "database-secret");
    assert.ok(evidence);
    assert.equal("database" in evidence, false);
    assert.equal("access" in evidence, false);
    for (const { url } of world.calls) assert.doesNotMatch(url, /versions|secrets\/[^?]*:getIamPolicy/);
  });
});

describe("pins across the reads", () => {
  for (const [label, listed, during] of [
    ["a lease taken after every row read", ids.worker, (world) => world.queues.putObject(key("__lease__"), { token: "x", expiresAt: Number.MAX_SAFE_INTEGER })],
    ["a migrated lease", ids.worker, (world) => world.queues.putObject(key("__lease__"), { token: "migrated:dynamodb", expiresAt: 1 })],
    ["a surviving row rewritten", ids.worker, (world) => {
      world.queues.putObject(key(ids.worker), world.queues.objects.get(key(ids.worker)).body);
    }],
    ["a retired row reappearing", ids.accessorWorker, (world) => world.queues.putObject(key(ids.accessorWorker), {})],
  ]) {
    test(`refuses ${label} at the final listing`, async () => {
      const world = worldAt("database-access");
      let count = 0;
      // The second listing of this key is the final pin.
      world.hooks.push((url) => {
        if (url.hostname === "storage.googleapis.com" && url.searchParams.get("prefix") === key(listed) && ++count === 2) {
          during(world);
        }
      });
      assert.equal(await read(world, "database-access"), undefined);
      assert.equal(count, 2);
    });
  }

  test("refuses a lease that was held when the reads began, even once released", async () => {
    const world = worldAt("tasks-invocation");
    world.queues.putObject(key("__lease__"), { token: "x", expiresAt: Number.MAX_SAFE_INTEGER });
    let count = 0;
    world.hooks.push((url) => {
      if (url.hostname === "storage.googleapis.com" && url.searchParams.get("prefix") === key(ids.worker) && ++count === 1) {
        world.queues.objects.delete(key("__lease__"));
      }
    });
    assert.equal(await read(world, "tasks-invocation"), undefined);
    assert.equal(count, 0);
    world.queues.objects.delete(key("__lease__"));
    assert.ok(await read(world, "tasks-invocation"));
  });

  test("a transport failure or redirect is doubt", async () => {
    for (const answer of [() => { throw new Error("private provider error"); }, () => Response.redirect("https://example.invalid/", 302)]) {
      const world = worldAt("tasks-invocation");
      world.hooks.push((url) => url.hostname === "iam.googleapis.com" && url.pathname.endsWith(":getIamPolicy") ? answer() : undefined);
      assert.equal(await read(world, "tasks-invocation"), undefined);
      const evidence = await read(worldAt("tasks-invocation"), "tasks-invocation");
      assert.equal(await verifyLiveDeliveryFoundation(world.own.options, "tasks-invocation", undefined, evidence), false);
    }
  });
});

describe("live verification against a receipt", () => {
  test("refuses a receipt that is not exactly the step's", async () => {
    const world = worldAt("database-access");
    const created = createdFor(desired);
    const receipt = await read(world, "database-access");
    assert.ok(receipt);
    const variants = [
      undefined, {}, { ...receipt, extra: 1 }, { ...receipt, queuePolicies: { x: "AgME" } },
      { ...receipt, generations: { ...receipt.generations, [ids.accessorApi]: "1" } },
      { ...receipt, generations: { ...receipt.generations, [ids.api]: "0" } },
      { ...receipt, accounts: { ...receipt.accounts, api: { ...receipt.accounts.api, generation: "1" } } },
      { ...receipt, accounts: { ...receipt.accounts, worker: { ...receipt.accounts.worker, uniqueId: receipt.accounts.api.uniqueId } } },
      { ...receipt, accountPolicies: { ...receipt.accountPolicies, api: "not base64!" } },
      { ...receipt, database: { ...receipt.database, generation: "1" } },
      { ...receipt, access: undefined },
      Object.fromEntries(Object.entries(receipt).filter(([name]) => name !== "access")),
    ];
    world.calls.length = 0;
    for (const variant of variants) {
      assert.equal(await verifyLiveDeliveryFoundation(world.own.options, "database-access", created, variant), false);
    }
    assert.equal(world.calls.length, 0);
    const after = worldAt("database-secret");
    const evidence = await read(after, "database-secret");
    assert.equal(await verifyLiveDeliveryFoundation(after.own.options, "database-secret", undefined, { ...evidence, database: receipt.database, access: receipt.access }), false);
    assert.equal(await verifyLiveDeliveryFoundation(after.own.options, "database-secret", undefined, evidence), true);
  });

  for (const [label, change] of [
    ["a changed account policy etag", (world) => { world.queues.invokerPolicies.get(accounts.worker).etag = "AgMF"; }],
    ["a changed secret policy etag", (world) => { world.own.deployment.accessPolicy.etag = "BwA="; }],
    ["a changed secret etag", (world) => { world.own.deployment.secret.live.etag = '"other"'; }],
    ["a deleted surviving account", (world) => world.accounts.delete(`projects/${project}/serviceAccounts/${accounts.worker}`)],
    ["the sibling's receipt", () => {}],
  ]) {
    test(`refuses ${label}`, async () => {
      const world = worldAt("database-access");
      const receipt = await read(world, "database-access");
      const theirs = await read(world, "database-access", world.other);
      assert.ok(receipt && theirs);
      change(world);
      const used = label === "the sibling's receipt" ? theirs : receipt;
      assert.equal(await verifyLiveDeliveryFoundation(world.own.options, "database-access", createdFor(desired), used), false);
      assert.equal(await verifyLiveDeliveryFoundation(world.other.options, "database-access", createdFor(sibling), theirs), true);
    });
  }
});

// The declaration still lists every account the reader covers.
test("the fixture's accounts are the declared ones", () => {
  assert.deepEqual(Object.keys(previewAccountLogicalIds), roles);
  for (const role of roles) assert.equal(previewAccountLogicalIds[role], ids[role]);
});
