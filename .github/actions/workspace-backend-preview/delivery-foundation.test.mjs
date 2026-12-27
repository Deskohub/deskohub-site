import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  previewAccountLogicalIds,
  previewDeliverySteps,
  previewDeploymentSecret,
  previewFoundationSecrets,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readDeliveryFoundation, verifyLiveDeliveryFoundation } from "./delivery-foundation.mjs";
import { createdFor, deliverySandbox, policyEtags, settingsCreatedFor } from "./delivery-foundation.test-utils.mjs";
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
  settingsSecret: "PreviewEnvironmentSettingsSecret",
  settingsAccessorApi: "PreviewEnvironmentSettingsSecretAccessorApi",
  settingsAccessorWorker: "PreviewEnvironmentSettingsSecretAccessorWorker",
  tokenCreator: "PreviewEnvironmentTasksInvokerTokenCreator",
  actAsApi: "PreviewEnvironmentTasksInvokerActAsApi",
  actAsWorker: "PreviewEnvironmentTasksInvokerActAsWorker",
};
const roles = ["api", "worker", "frontend-invoker", "tasks-invoker", "scheduler-invoker"];
const databaseAccessors = [ids.accessorApi, ids.accessorWorker];
const settingsAccessors = [ids.settingsAccessorApi, ids.settingsAccessorWorker];
const invocation = [ids.tokenCreator, ids.actAsApi, ids.actAsWorker];
const everything = [
  ...roles.map((role) => ids[role]),
  ids.secret,
  ...databaseAccessors,
  ids.settingsSecret,
  ...settingsAccessors,
  ...invocation,
];
const without = (list, removed) => list.filter((id) => !removed.includes(id));
const afterDatabaseAccess = without(everything, databaseAccessors);
const afterDatabaseSecret = without(afterDatabaseAccess, [ids.secret]);
const afterSettingsAccess = without(afterDatabaseSecret, settingsAccessors);
const afterSettingsSecret = without(afterSettingsAccess, [ids.settingsSecret]);
const afterInvocation = without(afterSettingsSecret, invocation);

/** `[afterStep, surviving rows, retired roles]` for every point of the teardown. */
const points = [
  [null, everything, []],
  ["tasks-worker-invoker", everything, []],
  ["scheduler-worker-invoker", everything, []],
  ["tasks-worker-service", everything, []],
  ["scheduler-worker-service", everything, []],
  ["api-service", everything, []],
  ["database-access", afterDatabaseAccess, []],
  ["database-secret", afterDatabaseSecret, []],
  ["settings-access", afterSettingsAccess, []],
  ["settings-secret", afterSettingsSecret, []],
  ["tasks-invocation", afterInvocation, []],
  ["api-account", without(afterInvocation, [ids.api]), ["api"]],
  ["worker-account", without(afterInvocation, [ids.api, ids.worker]), ["api", "worker"]],
  ["tasks-invoker-account", [ids["frontend-invoker"], ids["scheduler-invoker"]], ["api", "worker", "tasks-invoker"]],
  ["scheduler-invoker-account", [ids["frontend-invoker"]], ["api", "worker", "tasks-invoker", "scheduler-invoker"]],
  ["frontend-invoker-account", [], roles],
];
const stepIndex = (afterStep) => afterStep === null ? 0 : previewDeliverySteps.findIndex(({ id }) => id === afterStep) + 1;
const databaseSurvives = (afterStep) => stepIndex(afterStep) < stepIndex("database-secret");
const settingsSurvives = (afterStep) => stepIndex(afterStep) < stepIndex("settings-secret");
const createdAt = (target, afterStep) => databaseSurvives(afterStep) ? createdFor(target) : undefined;

/** A world where both PRs at the same head reached `afterStep`. */
const worldAt = (afterStep, siblingStep = afterStep) => {
  const world = deliverySandbox([desired, sibling]);
  const own = world.retire(desired, afterStep);
  const other = world.retire(sibling, siblingStep);
  return { ...world, own, other };
};

const read = (world, afterStep, target = world.own, recordDeployment) =>
  readDeliveryFoundation(target.options, afterStep, createdAt(target.desired, afterStep), recordDeployment);

// Exact provider URLs, rebuilt by hand.
const storage = `https://storage.googleapis.com/storage/v1/b/${bucket}/o`;
const listing = (name) => `GET ${storage}?${new URLSearchParams({ prefix: name, maxResults: "10", fields: "items(name,generation),nextPageToken" })}`;
const media = (name, generation) => `GET ${storage}/${encodeURIComponent(name)}?alt=media&generation=${generation}`;
const iam = `https://iam.googleapis.com/v1/projects/${project}/serviceAccounts`;
const secretUrl = `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${desired.environment_id}-database`;
const settingsUrl = `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${desired.environment_id}-settings`;

const liveUrls = (afterStep, retired) => {
  const kept = roles.filter((role) => !retired.includes(role));
  const urls = [
    `GET ${iam}?pageSize=100&fields=accounts%28name%2Cemail%2CprojectId%29%2CnextPageToken`,
    `GET https://secretmanager.googleapis.com/v1/projects/${project}/secrets?pageSize=100&fields=secrets%28name%29%2CnextPageToken`,
    ...roles.map((role) => `GET ${iam}/${encodeURIComponent(accounts[role])}`),
    ...kept.map((role) => `POST ${iam}/${encodeURIComponent(accounts[role])}:getIamPolicy?options.requestedPolicyVersion=3`),
    `GET ${secretUrl}`,
    `GET ${settingsUrl}`,
  ];
  if (databaseSurvives(afterStep)) {
    urls.push(`GET ${secretUrl}:getIamPolicy?options.requestedPolicyVersion=3`, `GET ${secretUrl}/versions?pageSize=2`, `GET ${secretUrl}/versions/1`);
  }
  if (settingsSurvives(afterStep)) {
    urls.push(`GET ${settingsUrl}:getIamPolicy?options.requestedPolicyVersion=3`, `GET ${settingsUrl}/versions?pageSize=2`, `GET ${settingsUrl}/versions/1`);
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
    test(`after ${afterStep ?? "the drain"}: exact rows, accounts, policies and secrets`, async () => {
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
      if (databaseSurvives(afterStep)) {
        const { live } = world.own.deployment.secret;
        expected.database = { generation: generations[ids.secret], createTime: live.createTime, etag: live.etag };
        expected.access = stepIndex(afterStep) >= stepIndex("database-access") ? policyEtags.accessRetired : policyEtags.access;
      }
      if (settingsSurvives(afterStep)) {
        const { live } = world.own.deployment.settings;
        expected.settings = { generation: generations[ids.settingsSecret], createTime: live.createTime, etag: live.etag };
        expected.settingsAccess = stepIndex(afterStep) >= stepIndex("settings-access") ? policyEtags.settingsAccessRetired : policyEtags.settingsAccess;
        expected.settingsVersion = settingsCreatedFor(desired);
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
    const world = worldAt("settings-access", "database-secret");
    const [one, two] = await Promise.all([read(world, "settings-access"), read(world, "database-secret", world.other)]);
    assert.ok(one);
    assert.ok(two);
    assert.equal(Object.keys(one.generations).length, afterSettingsAccess.length);
    assert.equal(Object.keys(two.generations).length, afterDatabaseSecret.length);
    assert.equal(one.settingsAccess, policyEtags.settingsAccessRetired);
    assert.equal(two.settingsAccess, policyEtags.settingsAccess);
    assert.equal(await read(world, "database-secret"), undefined);
    assert.equal(await read(world, "settings-access", world.other), undefined);
  });

  test("allows database and settings accessors to spell their own secret parents independently", async () => {
    const world = worldAt(null);
    for (const id of databaseAccessors) {
      const row = world.queues.objects.get(key(id)).body;
      row.props.name = world.own.deployment.secret.live.name;
      row.attr.name = world.own.deployment.secret.live.name;
    }
    const evidence = await read(world, null);
    assert.ok(evidence);
    assert.equal(
      await verifyLiveDeliveryFoundation(world.own.options, null, createdFor(desired), evidence),
      true
    );
  });

  test("permits a supplied recordDeployment only while all foundation grants for both secrets survive", async () => {
    const deploymentId = "dpl_SyntheticRecord01";
    const deploymentSecret = previewDeploymentSecret(desired.environment_id, deploymentId);

    for (const afterStep of [null, "tasks-worker-invoker", "api-service"]) {
      const world = worldAt(afterStep);
      // Missing deployment secret in sandbox listing is refused.
      assert.equal(await read(world, afterStep, world.own, deploymentId), undefined);

      world.secrets.set(deploymentSecret.name, {});
      // Without recordDeployment, the runtime secret is an unexpected extra PR secret.
      assert.equal(await read(world, afterStep), undefined);
      const evidence = await read(world, afterStep, world.own, deploymentId);
      assert.ok(evidence);
      assert.equal(
        await verifyLiveDeliveryFoundation(world.own.options, afterStep, createdAt(desired, afterStep), evidence, deploymentId),
        true
      );
      assert.equal(
        await verifyLiveDeliveryFoundation(world.own.options, afterStep, createdAt(desired, afterStep), evidence),
        false
      );
      // Sibling without deployment secret still reads.
      assert.ok(await read(world, afterStep, world.other));
    }

    // Once database-access retires database grants (or any later step), recordDeployment is refused with zero calls.
    for (const afterStep of ["database-access", "database-secret", "settings-access", "settings-secret", "tasks-invocation", "api-account"]) {
      const world = worldAt(afterStep);
      const evidence = await read(world, afterStep);
      assert.ok(evidence);
      world.calls.length = 0;
      assert.equal(await read(world, afterStep, world.own, deploymentId), undefined);
      assert.equal(
        await verifyLiveDeliveryFoundation(world.own.options, afterStep, createdAt(desired, afterStep), evidence, deploymentId),
        false
      );
      assert.equal(world.calls.length, 0);
    }

    // Malformed recordDeployment values are refused before any provider call.
    const world = worldAt("api-service");
    const valid = await read(world, "api-service");
    assert.ok(valid);
    world.calls.length = 0;
    for (const bad of [null, "", "not-a-deployment", new String(deploymentId), [deploymentId], { deploymentId }]) {
      assert.equal(await read(world, "api-service", world.own, bad), undefined);
      assert.equal(await verifyLiveDeliveryFoundation(world.own.options, "api-service", createdFor(desired), valid, bad), false);
    }
    assert.equal(world.calls.length, 0);
  });
});

describe("refused input", () => {
  test("only null or a canonical step ID, an exact reader and the version its step allows", async () => {
    const world = worldAt("database-access");
    const created = createdFor(desired);
    const { options } = world.own;
    for (const afterStep of [undefined, "", "registry", "frontend-invoker", "DATABASE-ACCESS", "SETTINGS-ACCESS",
      new String("database-access"), new String("settings-secret"), ["database-access"], previewDeliverySteps[6], 6, Symbol("database-access")]) {
      assert.equal(await readDeliveryFoundation(options, afterStep, created), undefined);
      assert.equal(await verifyLiveDeliveryFoundation(options, afterStep, created, {}), false);
    }
    const getter = { version: "1", etag: created.etag };
    Object.defineProperty(getter, "createTime", { enumerable: true, get: () => created.createTime });
    for (const value of [undefined, null, { ...created, version: 1 }, { ...created, extra: true }, getter,
      new Proxy(created, {}), { ...created, createTime: "yesterday" },
      Object.assign(Object.create({ inherited: true }), created)]) {
      assert.equal(await readDeliveryFoundation(options, "database-access", value), undefined);
    }
    for (const reader of [undefined, new Proxy(options, {}), { ...options, request: new Proxy(options.request, {}) },
      { ...options, now: new Proxy(options.now, {}) }, { ...options, extra: 1 }, { ...options, desired: sibling.resources },
      { ...options, accessToken: "" }, { ...options, request: undefined }, { ...options, now: 5 }]) {
      assert.equal(await readDeliveryFoundation(reader, "database-access", created), undefined);
    }
    assert.equal(world.calls.length, 0);

    for (const step of ["database-secret", "settings-access", "settings-secret"]) {
      const later = worldAt(step);
      assert.equal(await readDeliveryFoundation(later.own.options, step, createdFor(desired)), undefined);
      assert.equal(await readDeliveryFoundation(later.own.options, step, settingsCreatedFor(desired)), undefined);
      assert.equal(await readDeliveryFoundation(later.own.options, step, null), undefined);
      assert.equal(later.calls.length, 0);
      assert.ok(await readDeliveryFoundation(later.own.options, step, undefined));
    }
  });

  test("a step that has not happened yet, or one already past, does not match", async () => {
    const world = worldAt("database-access");
    for (const afterStep of [null, "api-service", "database-secret", "settings-access", "settings-secret", "tasks-invocation"]) {
      assert.equal(await read(world, afterStep), undefined);
    }
    const atSettingsAccess = worldAt("settings-access");
    for (const afterStep of ["database-access", "database-secret", "settings-secret", "tasks-invocation"]) {
      assert.equal(await read(atSettingsAccess, afterStep), undefined);
    }
  });
});

const owned = (world, role) => world.accounts.get(`projects/${project}/serviceAccounts/${accounts[role]}`);
const foreign = "serviceAccount:outsider@example.iam.gserviceaccount.com";

describe("drift", () => {
  for (const [label, afterStep, change] of [
    ["a stale database accessor row after database-access", "database-access", (world) => {
      world.queues.putObject(key(ids.accessorApi), {});
    }],
    ["a stale settings accessor row after settings-access", "settings-access", (world) => {
      world.queues.putObject(key(ids.settingsAccessorApi), {});
    }],
    ["a stale settings secret row after settings-secret", "settings-secret", (world) => {
      world.queues.putObject(key(ids.settingsSecret), {});
    }],
    ["a stale service row after its step", "api-service", (world) => {
      world.queues.putObject(key(previewServiceLogicalIds.api), {});
    }],
    ["a stale account row after its account was deleted", "api-account", (world) => {
      world.queues.putObject(key(ids.api), {});
    }],
    ["a missing surviving grant row", null, (world) => world.queues.objects.delete(key(ids.tokenCreator))],
    ["a missing surviving settings grant row", "database-secret", (world) => world.queues.objects.delete(key(ids.settingsAccessorWorker))],
    ["an adopted surviving row", null, (world) => { world.queues.objects.get(key(ids.actAsApi)).body.adopting = true; }],
    ["an interrupted surviving database row", "database-access", (world) => {
      world.queues.objects.get(key(ids.secret)).body.status = "deleting";
    }],
    ["an interrupted surviving settings row", "settings-access", (world) => {
      world.queues.objects.get(key(ids.settingsSecret)).body.status = "deleting";
    }],
    ["a foreign grant row", null, (world) => {
      world.queues.objects.get(key(ids.actAsWorker)).body.attr.member = foreign;
    }],
    ["a settings grant row pointing at the database secret", "database-secret", (world) => {
      world.queues.objects.get(key(ids.settingsAccessorApi)).body.props.name = world.own.deployment.secret.live.name;
      world.queues.objects.get(key(ids.settingsAccessorApi)).body.attr.name = world.own.deployment.secret.live.name;
    }],
    ["database accessor rows spelling the secret parent differently", null, (world) => {
      const apiRow = world.queues.objects.get(key(ids.accessorApi)).body;
      apiRow.props.name = world.own.deployment.secret.live.name;
      apiRow.attr.name = world.own.deployment.secret.live.name;
    }],
    ["settings accessor rows spelling the secret parent differently", "database-secret", (world) => {
      const apiRow = world.queues.objects.get(key(ids.settingsAccessorApi)).body;
      apiRow.props.name = world.own.deployment.settings.live.name;
      apiRow.attr.name = world.own.deployment.settings.live.name;
    }],
    ["an idle lease that is still held", null, (world) => {
      world.queues.putObject(key("__lease__"), { token: "other", expiresAt: Number.MAX_SAFE_INTEGER });
    }],
    ["a stale accessor on the database secret", "database-access", (world) => {
      world.own.deployment.accessPolicy.bindings = [{ role: "roles/secretmanager.secretAccessor", members: ["serviceAccount:" + accounts.api] }];
    }],
    ["a missing accessor on the database secret", null, (world) => world.own.deployment.accessPolicy.bindings[0].members.pop()],
    ["a foreign accessor on the database secret", null, (world) => world.own.deployment.accessPolicy.bindings[0].members.push(foreign)],
    ["a version-zero empty database secret policy", "database-access", (world) => { world.own.deployment.accessPolicy.version = 0; }],
    ["a stale accessor on the settings secret", "settings-access", (world) => {
      world.own.deployment.settingsPolicy.bindings = [{ role: "roles/secretmanager.secretAccessor", members: ["serviceAccount:" + accounts.api] }];
    }],
    ["a missing accessor on the settings secret", "database-secret", (world) => world.own.deployment.settingsPolicy.bindings[0].members.pop()],
    ["a foreign accessor on the settings secret", "database-secret", (world) => world.own.deployment.settingsPolicy.bindings[0].members.push(foreign)],
    ["a conditional binding on the settings secret", "database-secret", (world) => {
      world.own.deployment.settingsPolicy.bindings[0].condition = { expression: "true" };
    }],
    ["a version-zero empty settings secret policy", "settings-access", (world) => { world.own.deployment.settingsPolicy.version = 0; }],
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
    ["a retired database secret still live", "database-secret", (world) => {
      world.secrets.set(world.own.deployment.secret.live.name, world.own.retiredSecret);
    }],
    ["a retired settings secret still live", "settings-secret", (world) => {
      world.secrets.set(world.own.deployment.settings.live.name, world.own.retiredSettings);
    }],
    ["an extra PR account", "frontend-invoker-account", (world) => {
      const email = `${desired.environment_id}-extra@${project}.iam.gserviceaccount.com`;
      const name = `projects/${project}/serviceAccounts/${email}`;
      world.accounts.set(name, { live: { name, projectId: project, email } });
    }],
    ["an extra PR secret", "settings-secret", (world) => {
      world.secrets.set(`projects/${project}/secrets/${desired.environment_id}-extra`, {});
    }],
    ["a recreated account", "database-secret", (world) => { owned(world, "worker").live.uniqueId = "109999999999999999999"; }],
    ["a recreated database secret", null, (world) => { world.own.deployment.secret.live.createTime = "2026-12-16T00:00:00Z"; }],
    ["a recreated settings secret", "database-secret", (world) => { world.own.deployment.settings.live.createTime = "2026-12-16T00:00:00Z"; }],
    ["a settings secret with database ownership labels", "database-secret", (world) => {
      world.own.deployment.settings.live.labels = structuredClone(world.own.deployment.secret.live.labels);
    }],
    ["a deleted surviving settings secret", "settings-access", (world) => {
      world.secrets.delete(world.own.deployment.settings.live.name);
    }],
    ["a second database secret version", "api-service", (world) => {
      const version = world.own.version;
      world.hooks.push((url) => url.href.startsWith(`${secretUrl}/versions?`)
        ? Response.json({ versions: [{ ...version, name: version.name.replace(/1$/, "2") }, version] }) : undefined);
    }],
    ["changed database version metadata", "database-access", (world) => { world.own.version.etag = '"version-two"'; }],
    ["an empty settings versions listing", "database-secret", (world) => {
      world.hooks.push((url) => url.href.startsWith(`${settingsUrl}/versions?`) ? Response.json({}) : undefined);
    }],
    ["a second settings secret version", "database-secret", (world) => {
      const version = world.own.settingsVersion;
      world.hooks.push((url) => url.href.startsWith(`${settingsUrl}/versions?`)
        ? Response.json({ versions: [{ ...version, name: version.name.replace(/1$/, "2") }, version] }) : undefined);
    }],
    ["a continued settings versions listing", "settings-access", (world) => {
      world.hooks.push((url) => url.href.startsWith(`${settingsUrl}/versions?`)
        ? Response.json({ versions: [world.own.settingsVersion], nextPageToken: "more" }) : undefined);
    }],
    ["a disabled settings version", "settings-access", (world) => { world.own.settingsVersion.state = "DISABLED"; }],
    ["a settings version without checksum acknowledgement", "database-secret", (world) => {
      delete world.own.settingsVersion.clientSpecifiedPayloadChecksum;
    }],
    ["a settings version point read disagreeing with the listing", "settings-access", (world) => {
      world.hooks.push((url) => url.pathname.endsWith(`/${desired.environment_id}-settings/versions/1`)
        ? Response.json({ ...world.own.settingsVersion, etag: '"settings-point-mismatch"' }) : undefined);
    }],
    ["a settings version naming the database secret", "database-secret", (world) => {
      world.own.settingsVersion.name = world.own.version.name;
    }],
    ["a disabled account", "tasks-invocation", (world) => { owned(world, "tasks-invoker").live.disabled = true; }],
  ]) {
    test(`refuses ${label}, and the sibling still reads`, async () => {
      const world = worldAt(afterStep);
      const full = worldAt(null);
      world.own.retiredApi = owned(world, "api") ?? { live: { ...full.accounts.get(`projects/${project}/serviceAccounts/${accounts.api}`).live } };
      world.own.retiredSecret = { secret: { live: structuredClone(world.own.deployment.secret.live) }, accessPolicy: { etag: "BwY=" } };
      world.own.retiredSettings = { secret: { live: structuredClone(world.own.deployment.settings.live) }, accessPolicy: { etag: "Bwg=" } };
      const before = await read(world, afterStep);
      assert.ok(before);
      change(world);
      assert.equal(await read(world, afterStep), undefined);
      assert.equal(await verifyLiveDeliveryFoundation(world.own.options, afterStep, createdAt(desired, afterStep), before),
        /row|lease/.test(label) ? true : false);
      assert.ok(await read(world, afterStep, world.other));
    });
  }

  test("the retired database secret carries no version or policy after its step, while settings stays proved", async () => {
    const world = worldAt("database-secret");
    const evidence = await read(world, "database-secret");
    assert.ok(evidence);
    assert.equal("database" in evidence, false);
    assert.equal("access" in evidence, false);
    assert.ok(evidence.settings);
    assert.equal(evidence.settingsAccess, policyEtags.settingsAccess);
    assert.deepEqual(evidence.settingsVersion, settingsCreatedFor(desired));
    for (const { url } of world.calls) {
      assert.doesNotMatch(url, new RegExp(`${desired.environment_id}-database(?:/versions|:getIamPolicy)`));
    }
  });

  test("no settings fields or secret version/policy reads remain after settings-secret", async () => {
    const world = worldAt("settings-secret");
    const evidence = await read(world, "settings-secret");
    assert.ok(evidence);
    for (const field of ["database", "access", "settings", "settingsAccess", "settingsVersion"]) {
      assert.equal(field in evidence, false);
    }
    for (const { url } of world.calls) assert.doesNotMatch(url, /versions|secrets\/[^?]*:getIamPolicy/);
  });

  test("distinguishes verified secret and account deletion from unreadable absence", async () => {
    for (const [step, targetUrl] of [
      ["database-secret", secretUrl],
      ["settings-secret", settingsUrl],
      ["api-account", `${iam}/${encodeURIComponent(accounts.api)}`],
    ]) {
      const baseline = worldAt(step);
      const receipt = await read(baseline, step);
      assert.ok(receipt);
      for (const answer of [
        () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED", message: "denied" } }, { status: 403 }),
        () => Response.json({ error: { code: 500, status: "INTERNAL", message: "boom" } }, { status: 500 }),
        () => Response.json({}, { status: 404 }),
        () => Response.json({ error: { code: 404, status: "PERMISSION_DENIED" } }, { status: 404 }),
        () => new Response("not json", { status: 404 }),
        () => Response.redirect("https://example.invalid/", 302),
      ]) {
        const world = worldAt(step);
        world.hooks.push((url) => url.href === targetUrl ? answer() : undefined);
        assert.equal(await read(world, step), undefined);
        assert.equal(await verifyLiveDeliveryFoundation(world.own.options, step, undefined, receipt), false);
      }
    }

    // Unreadable state listing for a retired settings row cannot pass as absent.
    const world = worldAt("settings-secret");
    world.hooks.push((url) =>
      url.hostname === "storage.googleapis.com" && url.searchParams.get("prefix") === key(ids.settingsSecret)
        ? Response.json({ error: { code: 403 } }, { status: 403 })
        : undefined
    );
    assert.equal(await read(world, "settings-secret"), undefined);
  });
});

describe("pins across the reads", () => {
  for (const [label, afterStep, listed, during] of [
    ["a lease taken after every row read", "database-access", ids.worker, (world) => world.queues.putObject(key("__lease__"), { token: "x", expiresAt: Number.MAX_SAFE_INTEGER })],
    ["a migrated lease", "database-access", ids.worker, (world) => world.queues.putObject(key("__lease__"), { token: "migrated:dynamodb", expiresAt: 1 })],
    ["a surviving account row rewritten", "database-access", ids.worker, (world) => {
      world.queues.putObject(key(ids.worker), world.queues.objects.get(key(ids.worker)).body);
    }],
    ["a surviving settings secret row rewritten", "settings-access", ids.settingsSecret, (world) => {
      world.queues.putObject(key(ids.settingsSecret), world.queues.objects.get(key(ids.settingsSecret)).body);
    }],
    ["a retired database accessor row reappearing", "database-access", ids.accessorWorker, (world) => world.queues.putObject(key(ids.accessorWorker), {})],
    ["a retired settings secret row reappearing", "settings-secret", ids.settingsSecret, (world) => world.queues.putObject(key(ids.settingsSecret), {})],
  ]) {
    test(`refuses ${label} at the final listing`, async () => {
      const world = worldAt(afterStep);
      let count = 0;
      // The final listing of this key is the last pin (secret rows are also listed inside readPreview*Secret).
      const target = listed === ids.settingsSecret && afterStep === "settings-access" ? 3 : 2;
      world.hooks.push((url) => {
        if (url.hostname === "storage.googleapis.com" && url.searchParams.get("prefix") === key(listed) && ++count === target) {
          during(world);
        }
      });
      assert.equal(await read(world, afterStep), undefined);
      assert.equal(count, target);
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
    const getterVersion = { version: "1", etag: receipt.settingsVersion.etag };
    Object.defineProperty(getterVersion, "createTime", { enumerable: true, get: () => receipt.settingsVersion.createTime });
    const variants = [
      undefined, {}, new Proxy(receipt, {}), { ...receipt, extra: 1 }, { ...receipt, queuePolicies: { x: "AgME" } },
      { ...receipt, generations: { ...receipt.generations, [ids.accessorApi]: "1" } },
      { ...receipt, generations: { ...receipt.generations, [ids.api]: "0" } },
      { ...receipt, accounts: { ...receipt.accounts, api: { ...receipt.accounts.api, generation: "1" } } },
      { ...receipt, accounts: { ...receipt.accounts, worker: { ...receipt.accounts.worker, uniqueId: receipt.accounts.api.uniqueId } } },
      { ...receipt, accountPolicies: { ...receipt.accountPolicies, api: "not base64!" } },
      { ...receipt, database: { ...receipt.database, generation: "1" } },
      { ...receipt, access: undefined },
      Object.fromEntries(Object.entries(receipt).filter(([name]) => name !== "access")),
      { ...receipt, settings: { ...receipt.settings, generation: "1" } },
      { ...receipt, settings: { ...receipt.settings, extra: true } },
      { ...receipt, settingsAccess: undefined },
      { ...receipt, settingsAccess: "not base64!" },
      Object.fromEntries(Object.entries(receipt).filter(([name]) => name !== "settings")),
      Object.fromEntries(Object.entries(receipt).filter(([name]) => name !== "settingsAccess")),
      Object.fromEntries(Object.entries(receipt).filter(([name]) => name !== "settingsVersion")),
      { ...receipt, settingsVersion: undefined },
      { ...receipt, settingsVersion: { ...receipt.settingsVersion, version: "2" } },
      { ...receipt, settingsVersion: { ...receipt.settingsVersion, extra: true } },
      { ...receipt, settingsVersion: getterVersion },
    ];
    world.calls.length = 0;
    for (const variant of variants) {
      assert.equal(await verifyLiveDeliveryFoundation(world.own.options, "database-access", created, variant), false);
    }
    assert.equal(world.calls.length, 0);

    const afterDb = worldAt("database-secret");
    const dbGone = await read(afterDb, "database-secret");
    assert.ok(dbGone);
    afterDb.calls.length = 0;
    assert.equal(await verifyLiveDeliveryFoundation(afterDb.own.options, "database-secret", undefined, { ...dbGone, database: receipt.database, access: receipt.access }), false);
    assert.equal(await verifyLiveDeliveryFoundation(afterDb.own.options, "database-secret", undefined, Object.fromEntries(Object.entries(dbGone).filter(([name]) => name !== "settingsVersion"))), false);
    assert.equal(afterDb.calls.length, 0);
    assert.equal(await verifyLiveDeliveryFoundation(afterDb.own.options, "database-secret", undefined, dbGone), true);

    const afterSettings = worldAt("settings-secret");
    const bothGone = await read(afterSettings, "settings-secret");
    assert.ok(bothGone);
    afterSettings.calls.length = 0;
    for (const extra of [
      { settings: receipt.settings },
      { settingsAccess: receipt.settingsAccess },
      { settingsVersion: receipt.settingsVersion },
      { settings: receipt.settings, settingsAccess: receipt.settingsAccess, settingsVersion: receipt.settingsVersion },
      { database: receipt.database, access: receipt.access },
    ]) {
      assert.equal(await verifyLiveDeliveryFoundation(afterSettings.own.options, "settings-secret", undefined, { ...bothGone, ...extra }), false);
    }
    assert.equal(afterSettings.calls.length, 0);
    assert.equal(await verifyLiveDeliveryFoundation(afterSettings.own.options, "settings-secret", undefined, bothGone), true);
  });

  for (const [label, afterStep, change] of [
    ["a changed account policy etag", "database-access", (world) => { world.queues.invokerPolicies.get(accounts.worker).etag = "AgMF"; }],
    ["a changed database secret policy etag", "database-access", (world) => { world.own.deployment.accessPolicy.etag = "BwA="; }],
    ["a changed database secret etag", "database-access", (world) => { world.own.deployment.secret.live.etag = '"other"'; }],
    ["a database version point read mismatch during apply", "database-access", (world) => {
      world.hooks.push((url) => url.pathname.endsWith(`/${desired.environment_id}-database/versions/1`)
        ? Response.json({ ...world.own.version, etag: '"database-point-mismatch"' }) : undefined);
    }],
    ["a changed settings secret policy etag", "settings-access", (world) => { world.own.deployment.settingsPolicy.etag = "BwA="; }],
    ["a changed settings secret policy membership", "database-secret", (world) => { world.own.deployment.settingsPolicy.bindings[0].members.pop(); }],
    ["a changed settings secret etag", "settings-access", (world) => { world.own.deployment.settings.live.etag = '"other-settings"'; }],
    ["a changed settings secret createTime", "settings-access", (world) => { world.own.deployment.settings.live.createTime = "2026-12-16T00:00:00Z"; }],
    ["a changed settings version etag", "settings-access", (world) => { world.own.settingsVersion.etag = '"settings-two"'; }],
    ["a settings version point read mismatch during apply", "database-secret", (world) => {
      world.hooks.push((url) => url.pathname.endsWith(`/${desired.environment_id}-settings/versions/1`)
        ? Response.json({ ...world.own.settingsVersion, createTime: "2026-12-16T00:00:00Z" }) : undefined);
    }],
    ["a deleted surviving account", "database-access", (world) => world.accounts.delete(`projects/${project}/serviceAccounts/${accounts.worker}`)],
    ["a deleted surviving settings secret", "settings-access", (world) => world.secrets.delete(world.own.deployment.settings.live.name)],
    ["the sibling's receipt", "database-access", () => {}],
  ]) {
    test(`refuses ${label}`, async () => {
      const world = worldAt(afterStep);
      const receipt = await read(world, afterStep);
      const theirs = await read(world, afterStep, world.other);
      assert.ok(receipt && theirs);
      change(world);
      const used = label === "the sibling's receipt" ? theirs : receipt;
      assert.equal(await verifyLiveDeliveryFoundation(world.own.options, afterStep, createdAt(desired, afterStep), used), false);
      assert.equal(await verifyLiveDeliveryFoundation(world.other.options, afterStep, createdAt(sibling, afterStep), theirs), true);
    });
  }
});

// The declarations still list every account, secret and step the reader covers.
test("the fixture's accounts, secrets and steps are the declared ones", () => {
  assert.deepEqual(Object.keys(previewAccountLogicalIds), roles);
  for (const role of roles) assert.equal(previewAccountLogicalIds[role], ids[role]);
  assert.deepEqual(Object.keys(previewFoundationSecrets), ["database", "settings"]);
  assert.equal(previewFoundationSecrets.database.secret, ids.secret);
  assert.deepEqual(Object.values(previewFoundationSecrets.database.accessors), databaseAccessors);
  assert.equal(previewFoundationSecrets.settings.secret, ids.settingsSecret);
  assert.deepEqual(Object.values(previewFoundationSecrets.settings.accessors), settingsAccessors);
  assert.deepEqual(points.map(([step]) => step), [null, ...previewDeliverySteps.map(({ id }) => id)]);
});
