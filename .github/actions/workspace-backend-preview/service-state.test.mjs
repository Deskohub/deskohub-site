import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewServiceAccounts,
  previewServiceLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewServiceStateKey, readPreviewServiceIdentities } from "./service-state.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const project = "deskohub-workspace-sandbox";
const region = "europe-west1";
const stack = "DeskohubWorkspacePreviewEnvironment";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const roles = Object.keys(previewServiceLogicalIds);
const headSha = "a".repeat(40);
const now = () => 1_000_000;

const desiredFor = (pr, sha = headSha) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: sha,
    head_ref: `feat/pr-${pr}`,
  });

const serviceName = (desired, role) =>
  `projects/${project}/locations/${region}/services/${desired.resources.services[role]}`;
const revisionOf = (desired, role) => `${desired.resources.services[role]}-${desired.version.revision_tag}`;
const uidFor = (desired, index) =>
  `0000${index}000-0000-4000-8000-${desired.resources.pr_number.padStart(12, "0")}`;
const createTimeFor = (index) => `2026-12-0${index + 1}T10:00:00.123456789Z`;
const serviceGenerationFor = (index) => String(index + 2);

/** The Alchemy row the per-PR stack writes for one service, as the provider records it. */
const rowFor = (desired, role, index) => {
  const name = serviceName(desired, role);
  const revision = `${name}/revisions/${revisionOf(desired, role)}`;
  const serviceId = desired.resources.services[role];
  return {
    kind: "resource",
    resourceType: "GCP.Run.Service",
    fqn: previewServiceLogicalIds[role],
    logicalId: previewServiceLogicalIds[role],
    instanceId: "stub-instance",
    providerVersion: 1,
    status: "created",
    downstream: [],
    bindings: [],
    props: {
      serviceId,
      location: region,
      invokerIamDisabled: false,
      labels: { ...desired.resources.labels, "deskohub-preview-commit": desired.version.head_sha },
      template: { revision: revisionOf(desired, role) },
    },
    attr: {
      name,
      serviceId,
      project,
      location: region,
      labels: { ...desired.resources.labels, "deskohub-preview-commit": desired.version.head_sha },
      annotations: {},
      uri: desired.resources.service_origins[role],
      urls: [desired.resources.service_origins[role]],
      uid: uidFor(desired, index),
      ingress: "INGRESS_TRAFFIC_ALL",
      invokerIamDisabled: false,
      latestCreatedRevision: revision,
      latestReadyRevision: revision,
      terminalConditionState: "CONDITION_SUCCEEDED",
      reconciling: false,
      generation: serviceGenerationFor(index),
      createTime: createTimeFor(index),
      updateTime: createTimeFor(index),
      serviceAccount: desired.resources.service_accounts[previewServiceAccounts[role].runtime],
      managedServiceAccount: false,
      serviceAccountUniqueId: `10000000000000000000${index + 1}`,
      iamGrants: [],
    },
  };
};

/** `present` Cloud Run evidence for every role of a deployed PR. */
const evidenceFor = (desired) =>
  Object.fromEntries(
    roles.map((role, index) => [
      role,
      {
        state: "present",
        value: {
          name: desired.resources.services[role],
          ready: true,
          commit_sha: desired.version.head_sha,
          service_uid: uidFor(desired, index),
          service_generation: serviceGenerationFor(index),
          service_create_time: createTimeFor(index),
        },
      },
    ])
  );

/** Sandbox state by exact key, with a request log. */
const sandbox = () => {
  const objects = new Map();
  const calls = [];
  const hooks = [];
  let generation = 100;
  let inFlight = 0;
  let maxInFlight = 0;
  const putObject = (key, body) => objects.set(key, { generation: String(++generation), body });
  const deploy = (desired) => {
    roles.forEach((role, index) => {
      putObject(previewServiceStateKey(desired.environment_id, role), rowFor(desired, role, index));
    });
  };
  const handle = (url, options) => {
    if (options.method !== "GET" || options.body !== undefined) return Response.json({}, { status: 405 });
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
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      // Yield so concurrent reads overlap and hooks can move the state.
      await new Promise((resolve) => setTimeout(resolve, 1));
      const url = new URL(input);
      const response = handle(url, options);
      for (const hook of hooks) hook(url, options);
      return response;
    } finally {
      inFlight -= 1;
    }
  };
  return {
    objects,
    calls,
    hooks,
    putObject,
    deploy,
    request,
    get maxInFlight() {
      return maxInFlight;
    },
  };
};

const read = (world, desired, extra = {}) =>
  readPreviewServiceIdentities({
    desired,
    accessToken,
    request: world.request,
    now,
    services: evidenceFor(desired),
    ...extra,
  });

const deployed = (pr = 17) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  world.deploy(desired);
  return { world, desired };
};

const keyOf = (desired, role) => previewServiceStateKey(desired.environment_id, role);
const leaseKeyOf = (desired) => `${stack}/${desired.environment_id}/__lease__.json`;
const editRow = (world, desired, role, edit) => {
  const { body } = world.objects.get(keyOf(desired, role));
  const next = structuredClone(body);
  edit(next, desired);
  world.putObject(keyOf(desired, role), next);
};
const withEvidence = (desired, role, edit) => {
  const services = evidenceFor(desired);
  edit(services[role], services);
  return services;
};

describe("previewServiceStateKey", () => {
  test("names the stack's top-level row of each role in the PR's own stage", () => {
    const desired = desiredFor(17);
    assert.deepEqual([...roles].sort(), Object.keys(desired.resources.services).sort());
    // The logical IDs the per-PR stack declares its services under.
    const declared = {
      api: "PreviewEnvironmentApi",
      "tasks-worker": "PreviewEnvironmentTasksWorker",
      "scheduler-worker": "PreviewEnvironmentSchedulerWorker",
    };
    assert.deepEqual(
      Object.fromEntries(roles.map((role) => [role, previewServiceStateKey(desired.environment_id, role)])),
      Object.fromEntries(
        Object.entries(declared).map(([role, id]) => [role, `${stack}/${desired.environment_id}/${id}.json`])
      )
    );
  });
});

describe("readPreviewServiceIdentities", () => {
  test("returns every role's row generation and observed service identity", async () => {
    const { world, desired } = deployed();
    const identities = await read(world, desired);
    assert.deepEqual(
      identities,
      Object.fromEntries(
        roles.map((role, index) => [
          role,
          {
            generation: world.objects.get(keyOf(desired, role)).generation,
            uid: uidFor(desired, index),
            serviceGeneration: serviceGenerationFor(index),
            runtimeUniqueId: `10000000000000000000${index + 1}`,
            createTime: createTimeFor(index),
          },
        ])
      )
    );
    assert.equal(Object.getPrototypeOf(identities), Object.prototype);
  });

  test("sends only state reads, refusing redirects, for the PR's exact rows", async () => {
    const { world, desired } = deployed();
    assert.ok(await read(world, desired));
    const listUrl = (key) =>
      `https://storage.googleapis.com/storage/v1/b/${bucket}/o?${new URLSearchParams({
        prefix: key,
        maxResults: "10",
        fields: "items(name,generation),nextPageToken",
      })}`;
    const expected = [listUrl(leaseKeyOf(desired)), listUrl(leaseKeyOf(desired))];
    for (const role of roles) {
      const key = keyOf(desired, role);
      expected.push(
        listUrl(key),
        listUrl(key),
        `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(key)}?alt=media&generation=${world.objects.get(key).generation}`
      );
    }
    assert.deepEqual(world.calls.map(({ url }) => url).sort(), expected.sort());
    for (const { options } of world.calls) {
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
    }
  });

  test("reads the roles concurrently, between the two lease checks", async () => {
    const { world, desired } = deployed();
    assert.ok(await read(world, desired));
    assert.ok(world.maxInFlight >= roles.length);
    const lease = encodeURIComponent(leaseKeyOf(desired));
    const leaseCalls = world.calls
      .map(({ url }, index) => (url.includes(`prefix=${lease}`) ? index : -1))
      .filter((index) => index >= 0);
    assert.deepEqual(leaseCalls, [0, world.calls.length - 1]);
  });

  test("never reports absence: any missing row or unobserved service is doubt", async () => {
    const empty = sandbox();
    assert.equal(await read(empty, desiredFor(17)), undefined);

    for (const role of roles) {
      const missingRow = deployed();
      missingRow.world.objects.delete(keyOf(missingRow.desired, role));
      assert.equal(await read(missingRow.world, missingRow.desired), undefined, role);

      for (const entry of [undefined, { state: "absent" }, { state: "unknown", reason: "service-foreign" }]) {
        const { world, desired } = deployed();
        const services = withEvidence(desired, role, (_, all) => {
          if (entry === undefined) delete all[role];
          else all[role] = entry;
        });
        assert.equal(await read(world, desired, { services }), undefined, `${role} ${entry?.state}`);
        assert.equal(world.calls.length, 0);
      }
    }
  });

  test("refuses invalid desired, credentials, request and evidence before any read", async () => {
    const { world, desired } = deployed();
    const tampered = structuredClone(desired);
    tampered.resources.services.api = "wp-000000-1-api";
    const otherStage = structuredClone(desired);
    otherStage.resources.state.stage = "wp-000000-1";
    for (const options of [
      { desired: tampered },
      { desired: otherStage },
      { desired: undefined },
      { accessToken: "" },
      { accessToken: "bad token" },
      { request: "fetch" },
      { now: 0 },
      { services: undefined },
      { services: [] },
      { services: {} },
    ]) {
      assert.equal(await read(world, desired, options), undefined);
    }
    assert.equal(await readPreviewServiceIdentities(undefined), undefined);
    assert.equal(world.calls.length, 0);
  });

  test("requires canonical evidence of the PR's own services", async () => {
    const cases = {
      otherName: (entry) => (entry.value.name = "wp-000000-1-api"),
      noValue: (entry) => delete entry.value,
      upperUid: (entry) => (entry.value.service_uid = entry.value.service_uid.toUpperCase().replace("0000", "ABCD")),
      shortUid: (entry) => (entry.value.service_uid = entry.value.service_uid.slice(1)),
      bracedUid: (entry) => (entry.value.service_uid = `{${entry.value.service_uid}}`),
      noUid: (entry) => delete entry.value.service_uid,
      zeroGeneration: (entry) => (entry.value.service_generation = "0"),
      paddedGeneration: (entry) => (entry.value.service_generation = "02"),
      numericGeneration: (entry) => (entry.value.service_generation = 2),
      hugeGeneration: (entry) => (entry.value.service_generation = "1".repeat(20)),
      localTime: (entry) => (entry.value.service_create_time = "2026-12-01T10:00:00+01:00"),
      tooPrecise: (entry) => (entry.value.service_create_time = "2026-12-01T10:00:00.1234567891Z"),
      impossibleDate: (entry) => (entry.value.service_create_time = "2026-02-30T10:00:00Z"),
      dateOnly: (entry) => (entry.value.service_create_time = "2026-12-01"),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      const services = withEvidence(desired, "tasks-worker", edit);
      assert.equal(await read(world, desired, { services }), undefined, name);
      assert.equal(world.calls.length, 0, name);
    }
    // Whole-second timestamps are canonical too, when the row agrees.
    const { world, desired } = deployed();
    editRow(world, desired, "api", (row) => (row.attr.createTime = "2026-12-01T10:00:00Z"));
    const services = withEvidence(desired, "api", (entry) => (entry.value.service_create_time = "2026-12-01T10:00:00Z"));
    assert.ok(await read(world, desired, { services }));
  });

  test("requires distinct uids across roles", async () => {
    const { world, desired } = deployed();
    const shared = uidFor(desired, 0);
    editRow(world, desired, "scheduler-worker", (row) => (row.attr.uid = shared));
    const services = withEvidence(desired, "scheduler-worker", (entry) => (entry.value.service_uid = shared));
    assert.equal(await read(world, desired, { services }), undefined);
    assert.equal(world.calls.length, 0);
  });

  test("waits out a live deploy lease before and after the reads", async () => {
    const { world, desired } = deployed();
    world.putObject(leaseKeyOf(desired), { token: "deploy", expiresAt: now() + 1 });
    assert.equal(await read(world, desired), undefined);
    assert.ok(!world.calls.some(({ url }) => url.includes("alt=media") && !url.includes("__lease__")));

    world.putObject(leaseKeyOf(desired), { token: "deploy", expiresAt: now() });
    assert.ok(await read(world, desired));
    world.putObject(leaseKeyOf(desired), { token: "migrated:dynamodb", expiresAt: 0 });
    assert.equal(await read(world, desired), undefined);
    world.putObject(leaseKeyOf(desired), { token: "deploy" });
    assert.equal(await read(world, desired), undefined);

    const late = deployed();
    let rowReads = 0;
    late.world.hooks.push((url) => {
      if (url.searchParams.get("alt") === "media" && ++rowReads === roles.length) {
        late.world.putObject(leaseKeyOf(late.desired), { token: "deploy", expiresAt: now() + 60_000 });
      }
    });
    assert.equal(await read(late.world, late.desired), undefined);
  });

  test("detects any row whose generation moves during the reads", async () => {
    for (const role of roles) {
      const { world, desired } = deployed();
      const key = keyOf(desired, role);
      let moved = false;
      world.hooks.push((url) => {
        if (!moved && url.searchParams.get("alt") === "media") {
          moved = true;
          world.putObject(key, structuredClone(world.objects.get(key).body));
        }
      });
      assert.equal(await read(world, desired), undefined, role);
    }
    // A row replaced between listing and reading is gone at that generation.
    const { world, desired } = deployed();
    const key = keyOf(desired, "api");
    world.hooks.push((url) => {
      if (url.searchParams.get("prefix") === key) {
        world.putObject(key, structuredClone(world.objects.get(key).body));
      }
    });
    assert.equal(await read(world, desired), undefined);
  });

  test("refuses interrupted, adopted, malformed, foreign or misplaced rows", async () => {
    const cases = {
      creating: (row) => (row.status = "creating"),
      updating: (row) => (row.status = "updating"),
      replaced: (row) => (row.status = "replaced"),
      unknownStatus: (row) => (row.status = "ready"),
      adopting: (row) => (row.adopting = true),
      adoptionBlocked: (row) => (row.adoptionBlocked = true),
      type: (row) => (row.resourceType = "Run.Service"),
      logicalId: (row) => (row.logicalId = "PreviewEnvironmentTasksWorker"),
      nested: (row) => (row.fqn = `Parent/${row.logicalId}`),
      namespace: (row) => (row.namespace = "Parent"),
      providerMode: (row) => (row.providerMode = "local"),
      retained: (row) => (row.removalPolicy = "retain"),
      kind: (row) => (row.kind = "data"),
      noProps: (row) => delete row.props,
      arrayAttr: (row) => (row.attr = []),
      notJson: (row) => Object.keys(row).forEach((key) => delete row[key]),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      editRow(world, desired, "api", edit);
      assert.equal(await read(world, desired), undefined, name);
    }
    const { world, desired } = deployed();
    world.putObject(keyOf(desired, "api"), "not a row");
    assert.equal(await read(world, desired), undefined);
  });

  test("requires the declared props and canonical, private, self-run attributes", async () => {
    const otherDesired = desiredFor(170);
    const cases = {
      propsServiceId: (row) => (row.props.serviceId = otherDesired.resources.services.api),
      propsNoServiceId: (row) => delete row.props.serviceId,
      propsLocation: (row) => (row.props.location = "europe-west4"),
      propsNoLocation: (row) => delete row.props.location,
      attrName: (row) => (row.attr.name = serviceName(otherDesired, "api")),
      attrNumberName: (row) => (row.attr.name = row.attr.name.replace(project, "759037106024")),
      attrServiceId: (row) => (row.attr.serviceId = otherDesired.resources.services.api),
      attrProject: (row) => (row.attr.project = "deskohub-workspace-production"),
      attrLocation: (row) => (row.attr.location = "europe-west4"),
      public: (row) => (row.attr.invokerIamDisabled = true),
      noInvokerFlag: (row) => delete row.attr.invokerIamDisabled,
      reconciling: (row) => (row.attr.reconciling = true),
      noReconciling: (row) => delete row.attr.reconciling,
      managedAccount: (row) => (row.attr.managedServiceAccount = true),
      otherAccount: (row, desired) => (row.attr.serviceAccount = desired.resources.service_accounts.worker),
      foreignAccount: (row) =>
        (row.attr.serviceAccount = otherDesired.resources.service_accounts.api),
      noAccount: (row) => delete row.attr.serviceAccount,
      grants: (row) => (row.attr.iamGrants = [{ role: "roles/owner" }]),
      bindings: (row) => (row.bindings = [{ data: { iam: [] } }]),
      extraAttr: (row) => (row.attr.secrets = []),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      editRow(world, desired, "api", edit);
      assert.equal(await read(world, desired), undefined, name);
    }
    // Absent grants and bindings, and props the stack adds beyond the
    // service's identity, are still the declared service.
    const { world, desired } = deployed();
    editRow(world, desired, "api", (row) => {
      delete row.attr.iamGrants;
      delete row.bindings;
      row.props.scaling = { minInstanceCount: 0, maxInstanceCount: 3 };
    });
    assert.ok(await read(world, desired));
  });

  test("requires the desired head's revision as both latest created and latest ready", async () => {
    const older = desiredFor(17, "b".repeat(40));
    const cases = {
      staleReady: (row) => (row.attr.latestReadyRevision = revisionOf(older, "api")),
      staleCreated: (row) => (row.attr.latestCreatedRevision = revisionOf(older, "api")),
      // A newer revision created but not ready yet.
      pending: (row) =>
        (row.attr.latestCreatedRevision = `${row.attr.latestCreatedRevision.slice(0, -1)}0`),
      noReady: (row) => delete row.attr.latestReadyRevision,
      noCreated: (row) => delete row.attr.latestCreatedRevision,
      otherService: (row, desired) =>
        (row.attr.latestReadyRevision = revisionOf(desired, "tasks-worker")),
      otherParent: (row, desired) =>
        (row.attr.latestReadyRevision = `${serviceName(desired, "tasks-worker")}/revisions/${revisionOf(desired, "api")}`),
      nestedSuffix: (row) => (row.attr.latestReadyRevision = `${row.attr.latestReadyRevision}/extra`),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      editRow(world, desired, "api", edit);
      assert.equal(await read(world, desired), undefined, name);
    }
    // Bare revision IDs name the same revisions.
    const { world, desired } = deployed();
    editRow(world, desired, "api", (row, current) => {
      row.attr.latestReadyRevision = revisionOf(current, "api");
      row.attr.latestCreatedRevision = revisionOf(current, "api");
    });
    assert.ok(await read(world, desired));
    // The same rows do not prove a later head.
    assert.equal(
      await read(world, desiredFor(17, "c".repeat(40)), { services: evidenceFor(desired) }),
      undefined
    );
  });

  test("refuses rows that drifted from the observed live service", async () => {
    const cases = {
      recreated: (row) => (row.attr.uid = "ffffffff-0000-4000-8000-000000000017"),
      noUid: (row) => delete row.attr.uid,
      noRuntimeUid: (row) => delete row.attr.serviceAccountUniqueId,
      invalidRuntimeUid: (row) => (row.attr.serviceAccountUniqueId = "00"),
      numericRuntimeUid: (row) => (row.attr.serviceAccountUniqueId = 123),
      changedOutside: (row) => (row.attr.generation = "9"),
      numericGeneration: (row) => (row.attr.generation = Number(row.attr.generation)),
      noGeneration: (row) => delete row.attr.generation,
      createTime: (row) => (row.attr.createTime = "2026-12-01T10:00:00.12345678Z"),
      noCreateTime: (row) => delete row.attr.createTime,
    };
    for (const role of roles) {
      for (const [name, edit] of Object.entries(cases)) {
        const { world, desired } = deployed();
        editRow(world, desired, role, edit);
        assert.equal(await read(world, desired), undefined, `${role} ${name}`);
      }
    }
    // The live service moved on while the row stayed: doubt from the other side.
    const live = {
      recreated: (entry) => (entry.value.service_uid = "ffffffff-0000-4000-8000-000000000017"),
      changedOutside: (entry) => (entry.value.service_generation = "9"),
      createTime: (entry) => (entry.value.service_create_time = "2026-12-01T10:00:00Z"),
    };
    for (const [name, edit] of Object.entries(live)) {
      const { world, desired } = deployed();
      assert.equal(await read(world, desired, { services: withEvidence(desired, "api", edit) }), undefined, name);
    }
  });

  test("keeps concurrent PRs apart", async () => {
    const world = sandbox();
    const mine = desiredFor(17);
    const theirs = desiredFor(170);
    world.deploy(theirs);
    // Another PR's rows never stand in for this one's.
    assert.equal(await read(world, mine), undefined);
    assert.equal(await read(world, mine, { services: evidenceFor(theirs) }), undefined);

    world.deploy(mine);
    const [own, other] = await Promise.all([read(world, mine), read(world, theirs)]);
    assert.ok(own && other);
    for (const role of roles) {
      assert.equal(own[role].generation, world.objects.get(keyOf(mine, role)).generation);
      assert.equal(other[role].generation, world.objects.get(keyOf(theirs, role)).generation);
      assert.notEqual(own[role].uid, other[role].uid);
    }
    // Another PR's evidence never matches this PR's rows.
    assert.equal(await read(world, mine, { services: evidenceFor(theirs) }), undefined);

    // A deploy of the other PR leaves this PR's answer intact.
    const busy = sandbox();
    busy.deploy(mine);
    busy.deploy(theirs);
    busy.hooks.push(() => busy.putObject(keyOf(theirs, "api"), rowFor(theirs, "api", 0)));
    busy.putObject(leaseKeyOf(theirs), { token: "deploy", expiresAt: now() + 60_000 });
    assert.ok(await read(busy, mine));
    assert.equal(await read(busy, theirs), undefined);
  });

  test("never throws or leaks provider errors, bodies or tokens", async () => {
    const { world, desired } = deployed();
    const secret = "provider-secret-message";
    const failures = [
      async () => {
        throw new Error(`${secret} ${accessToken}`);
      },
      async () => new Response(`{"error":"${secret}"}`, { status: 500 }),
      async () => new Response("not json", { status: 200 }),
      async () => new Response(null, { status: 302, headers: { Location: "https://example.com" } }),
      async () => ({ status: 200, json: async () => ({}) }),
      async () =>
        new Response("x".repeat(16), { status: 200, headers: { "content-length": String(2 * 1024 * 1024) } }),
    ];
    for (const failure of failures) {
      for (const which of ["prefix=", "alt=media"]) {
        const request = (input, options) =>
          String(input).includes(which) ? failure(input, options) : world.request(input, options);
        assert.equal(await read(world, desired, { request }), undefined);
      }
    }
    const throwingNow = () => {
      throw new Error(secret);
    };
    world.putObject(leaseKeyOf(desired), { token: "deploy", expiresAt: 0 });
    assert.equal(await read(world, desired, { now: throwingNow }), undefined);
    const services = new Proxy(evidenceFor(desired), {
      get() {
        throw new Error(secret);
      },
    });
    assert.equal(await read(world, desired, { services }), undefined);
  });
});
