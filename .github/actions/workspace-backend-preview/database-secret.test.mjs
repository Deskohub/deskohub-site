import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewDatabaseSecretLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewDatabaseSecretStateKey, readPreviewDatabaseSecret } from "./database-secret.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const stack = "DeskohubWorkspacePreviewEnvironment";
const logicalId = previewDatabaseSecretLogicalIds.secret;
const createTime = "2026-12-01T10:00:00.123456Z";
const etag = '"16a1b2c3d4e5f6"';
const now = () => 1_000_000;

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });

const secretIdOf = (desired) => `${desired.environment_id}-database`;
// Secret Manager names the project by number in what it returns.
const secretName = (desired, parent = projectNumber) => `projects/${parent}/secrets/${secretIdOf(desired)}`;
const replication = () => ({ userManaged: { replicas: [{ location: "europe-west1" }] } });

/** The Alchemy row the per-PR stack writes for the database secret. */
const rowFor = (desired) => ({
  kind: "resource",
  resourceType: "GCP.SecretManager.Secret",
  fqn: logicalId,
  logicalId,
  instanceId: "stub-instance",
  providerVersion: 1,
  status: "created",
  downstream: [
    previewDatabaseSecretLogicalIds.accessors.api,
    previewDatabaseSecretLogicalIds.accessors.worker,
  ],
  bindings: [],
  props: { secretId: secretIdOf(desired), replication: replication() },
  attr: {
    name: secretName(desired),
    secretId: secretIdOf(desired),
    project,
    labels: {},
    annotations: {},
    replication: replication(),
    createTime,
    etag,
    topics: [],
    versionAliases: {},
  },
});

/** The secret's metadata as Secret Manager returns it. */
const secretFor = (desired) => ({
  name: secretName(desired),
  replication: replication(),
  createTime,
  labels: {
    "alchemy-stack": stack.toLowerCase(),
    "alchemy-stage": desired.environment_id,
    "alchemy-id": logicalId.toLowerCase(),
  },
  etag,
});

/** Sandbox state and secrets by exact name, with a request log. */
const sandbox = () => {
  const objects = new Map();
  const secrets = new Map();
  const calls = [];
  const hooks = [];
  let generation = 100;
  const putObject = (key, body) => objects.set(key, { generation: String(++generation), body });
  const deploy = (desired) => {
    putObject(previewDatabaseSecretStateKey(desired.environment_id), rowFor(desired));
    secrets.set(secretIdOf(desired), secretFor(desired));
  };
  const handle = (url, options) => {
    if (options.method !== "GET" || options.body !== undefined) return Response.json({}, { status: 405 });
    if (url.origin === "https://storage.googleapis.com") {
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
    }
    const match = /^\/v1\/projects\/deskohub-workspace-sandbox\/secrets\/([^/:]+)$/.exec(url.pathname);
    if (url.origin === "https://secretmanager.googleapis.com" && match && url.search === "") {
      const secret = secrets.get(decodeURIComponent(match[1]));
      return secret
        ? Response.json(structuredClone(secret))
        : Response.json(
            { error: { code: 404, status: "NOT_FOUND", message: `missing for ${accessToken}` } },
            { status: 404 }
          );
    }
    return Response.json({}, { status: 400 });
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
  return { objects, secrets, calls, hooks, putObject, deploy, request };
};

const read = (world, desired, extra = {}) =>
  readPreviewDatabaseSecret({ desired, accessToken, request: world.request, now, ...extra });

const deployed = (pr = 17) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  world.deploy(desired);
  return { world, desired };
};

const keyOf = (desired) => previewDatabaseSecretStateKey(desired.environment_id);
const leaseOf = (desired) => `${stack}/${desired.environment_id}/__lease__.json`;
const editRow = (world, desired, edit) => {
  const next = structuredClone(world.objects.get(keyOf(desired)).body);
  edit(next);
  world.putObject(keyOf(desired), next);
};
const isSecretRead = (url) => url.origin === "https://secretmanager.googleapis.com";

describe("previewDatabaseSecretStateKey", () => {
  test("names the top-level secret row in the PR's own stage", () => {
    const desired = desiredFor(17);
    assert.equal(keyOf(desired), `${stack}/${desired.environment_id}/PreviewEnvironmentDatabaseSecret.json`);
  });
});

describe("readPreviewDatabaseSecret", () => {
  test("returns the row generation and the live creation time and etag", async () => {
    const { world, desired } = deployed();
    const result = await read(world, desired);
    assert.deepEqual(result, { generation: world.objects.get(keyOf(desired)).generation, createTime, etag });
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
  });

  test("accepts a secret named by project ID as well as by number", async () => {
    const { world, desired } = deployed();
    editRow(world, desired, (row) => (row.attr.name = secretName(desired, project)));
    world.secrets.get(secretIdOf(desired)).name = secretName(desired, project);
    assert.ok(await read(world, desired));
  });

  test("sends only metadata reads, in order, refusing redirects", async () => {
    const { world, desired } = deployed();
    assert.ok(await read(world, desired));
    const listUrl = (key) =>
      `https://storage.googleapis.com/storage/v1/b/${bucket}/o?${new URLSearchParams({
        prefix: key,
        maxResults: "10",
        fields: "items(name,generation),nextPageToken",
      })}`;
    const key = keyOf(desired);
    assert.deepEqual(
      world.calls.map(({ url }) => url),
      [
        listUrl(leaseOf(desired)),
        listUrl(key),
        `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(key)}?alt=media&generation=${world.objects.get(key).generation}`,
        `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretIdOf(desired)}`,
        listUrl(key),
        listUrl(leaseOf(desired)),
      ]
    );
    for (const { url, options } of world.calls) {
      assert.doesNotMatch(url, /versions|:access|getIamPolicy/);
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
    }
  });

  test("never reports absence: a missing row or secret is doubt", async () => {
    const world = sandbox();
    assert.equal(await read(world, desiredFor(17)), undefined);
    assert.ok(!world.calls.some(({ url }) => url.startsWith("https://secretmanager")));

    const missingRow = deployed();
    missingRow.world.objects.delete(keyOf(missingRow.desired));
    assert.equal(await read(missingRow.world, missingRow.desired), undefined);

    const missingSecret = deployed();
    missingSecret.world.secrets.clear();
    assert.equal(await read(missingSecret.world, missingSecret.desired), undefined);
  });

  test("refuses non-canonical desired, credentials, request and clock before any read", async () => {
    const { world, desired } = deployed();
    const otherStage = structuredClone(desired);
    otherStage.resources.state.stage = "wp-000000-1";
    const otherBucket = structuredClone(desired);
    otherBucket.resources.state.bucket = "other-bucket";
    const otherRegion = structuredClone(desired);
    otherRegion.resources.region = "us-central1";
    const extraField = structuredClone(desired);
    extraField.resources.secret = "wp-000000-1-database";
    for (const options of [
      { desired: otherStage },
      { desired: otherBucket },
      { desired: otherRegion },
      { desired: extraField },
      { desired: undefined },
      { accessToken: "" },
      { accessToken: "bad token" },
      { request: "fetch" },
      { now: 0 },
    ]) {
      assert.equal(await read(world, desired, options), undefined);
    }
    assert.equal(await readPreviewDatabaseSecret(undefined), undefined);
    assert.equal(world.calls.length, 0);
  });

  test("waits out a live deploy lease before and after the reads", async () => {
    const { world, desired } = deployed();
    world.putObject(leaseOf(desired), { token: "deploy", expiresAt: now() + 1 });
    assert.equal(await read(world, desired), undefined);
    assert.ok(!world.calls.some(({ url }) => url.startsWith("https://secretmanager")));

    world.putObject(leaseOf(desired), { token: "deploy", expiresAt: now() });
    assert.ok(await read(world, desired));
    world.putObject(leaseOf(desired), { token: "migrated:dynamodb", expiresAt: 0 });
    assert.equal(await read(world, desired), undefined);
    world.putObject(leaseOf(desired), { token: "deploy" });
    assert.equal(await read(world, desired), undefined);

    const late = deployed();
    late.world.hooks.push((url) => {
      if (isSecretRead(url)) {
        late.world.putObject(leaseOf(late.desired), { token: "deploy", expiresAt: now() + 60_000 });
      }
    });
    assert.equal(await read(late.world, late.desired), undefined);
  });

  test("detects a row that moves during the reads", async () => {
    const { world, desired } = deployed();
    world.hooks.push((url) => {
      if (isSecretRead(url)) world.putObject(keyOf(desired), structuredClone(world.objects.get(keyOf(desired)).body));
    });
    assert.equal(await read(world, desired), undefined);

    // A row replaced between listing and reading is gone at that generation.
    const replaced = deployed();
    let listed = false;
    replaced.world.hooks.push((url) => {
      if (!listed && decodeURIComponent(url.search).includes(`prefix=${keyOf(replaced.desired)}`)) {
        listed = true;
        replaced.world.putObject(keyOf(replaced.desired), rowFor(replaced.desired));
      }
    });
    assert.equal(await read(replaced.world, replaced.desired), undefined);
  });

  test("detects a secret patched or recreated during the reads", async () => {
    const cases = {
      patched: (secret) => (secret.etag = '"16ffffffffffff"'),
      recreated: (secret) => (secret.createTime = "2026-12-02T10:00:00Z"),
      relabelled: (secret) => (secret.labels.extra = "x"),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      let first = true;
      world.hooks.push((url) => {
        // Move the secret after the row read, before the secret's own GET answers.
        if (first && url.pathname.includes("/o/")) {
          first = false;
          edit(world.secrets.get(secretIdOf(desired)));
        }
      });
      assert.equal(await read(world, desired), undefined, name);
    }
  });

  test("concurrent reads of distinct PRs stay independent", async () => {
    const world = sandbox();
    const prs = [17, 18, 170, 1878];
    const desireds = prs.map(desiredFor);
    desireds.forEach((desired) => world.deploy(desired));
    // PR 18's secret was recreated outside the stack: only it fails.
    world.secrets.get(secretIdOf(desireds[1])).createTime = "2026-12-03T00:00:00Z";
    const results = await Promise.all(desireds.map((desired) => read(world, desired)));
    assert.deepEqual(
      results.map((result) => result?.generation),
      desireds.map((desired, index) => (index === 1 ? undefined : world.objects.get(keyOf(desired)).generation))
    );
    for (const desired of desireds) {
      const own = world.calls.filter(({ url }) => url.includes(secretIdOf(desired)));
      assert.equal(own.length, 1);
    }
  });

  test("concurrent reads of one PR agree, and a deploy between them is seen", async () => {
    const { world, desired } = deployed();
    const [a, b] = await Promise.all([read(world, desired), read(world, desired)]);
    assert.deepEqual(a, b);
    assert.ok(a);

    let secretReads = 0;
    world.hooks.push((url) => {
      if (isSecretRead(url) && ++secretReads === 1) {
        editRow(world, desired, () => {});
      }
    });
    const results = await Promise.all([read(world, desired), read(world, desired)]);
    assert.ok(results.every((result) => result === undefined || result.generation !== a.generation));
    assert.ok(results.includes(undefined));
  });

  test("refuses interrupted, adopted, foreign or misplaced rows", async () => {
    const cases = {
      creating: (row) => (row.status = "creating"),
      updating: (row) => (row.status = "updating"),
      replaced: (row) => (row.status = "replaced"),
      unknownStatus: (row) => (row.status = "ready"),
      adopting: (row) => (row.adopting = true),
      adoptionBlocked: (row) => (row.adoptionBlocked = true),
      type: (row) => (row.resourceType = "GCP.SecretManager.SecretVersion"),
      logicalId: (row) => (row.logicalId = "PreviewEnvironmentDatabaseSecretAccessorApi"),
      nested: (row) => (row.fqn = `Parent/${row.logicalId}`),
      namespace: (row) => (row.namespace = "Parent"),
      providerMode: (row) => (row.providerMode = "local"),
      retained: (row) => (row.removalPolicy = "retain"),
      kind: (row) => (row.kind = "data"),
      noProps: (row) => delete row.props,
      arrayAttr: (row) => (row.attr = []),
      bindings: (row) => (row.bindings = [{ sid: "x" }]),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      editRow(world, desired, edit);
      assert.equal(await read(world, desired), undefined, name);
    }
    // An updated row without bindings is still the declared secret.
    const { world, desired } = deployed();
    editRow(world, desired, (row) => {
      row.status = "updated";
      delete row.bindings;
    });
    assert.ok(await read(world, desired));
  });

  test("requires exactly the declared props and the attributes they produce", async () => {
    const other = "wp-000000-1-database";
    const cases = {
      propsSecretId: (row) => (row.props.secretId = other),
      propsNoSecretId: (row) => delete row.props.secretId,
      propsAutomatic: (row) => (row.props.replication = { automatic: {} }),
      propsNoReplication: (row) => delete row.props.replication,
      propsRegion: (row) => (row.props.replication.userManaged.replicas[0].location = "us-central1"),
      propsTwoReplicas: (row) => row.props.replication.userManaged.replicas.push({ location: "europe-west4" }),
      propsKms: (row) => (row.props.replication.userManaged.replicas[0].customerManagedEncryption = { kmsKeyName: "k" }),
      propsLabels: (row) => (row.props.labels = { team: "x" }),
      propsTtl: (row) => (row.props.ttl = "86400s"),
      propsRotation: (row) => (row.props.rotation = { rotationPeriod: "3600s" }),
      attrName: (row) => (row.attr.name = `projects/${projectNumber}/secrets/${other}`),
      attrOtherProject: (row) => (row.attr.name = row.attr.name.replace(projectNumber, "123")),
      attrShortName: (row) => (row.attr.name = row.attr.secretId),
      attrSecretId: (row) => (row.attr.secretId = other),
      attrProject: (row) => (row.attr.project = projectNumber),
      attrLabels: (row) => (row.attr.labels = { team: "x" }),
      attrAnnotations: (row) => (row.attr.annotations = { owner: "x" }),
      attrTopics: (row) => (row.attr.topics = [{ name: "projects/x/topics/y" }]),
      attrAliases: (row) => (row.attr.versionAliases = { current: "1" }),
      attrAutomatic: (row) => (row.attr.replication = { automatic: {} }),
      attrNoReplication: (row) => delete row.attr.replication,
      attrKms: (row) => (row.attr.replication.userManaged.replicas[0].customerManagedEncryption = { kmsKeyName: "k" }),
      attrExpireTime: (row) => (row.attr.expireTime = "2027-01-01T00:00:00Z"),
      attrRotation: (row) => (row.attr.rotation = { rotationPeriod: "3600s" }),
      attrDestroyTtl: (row) => (row.attr.versionDestroyTtl = "86400s"),
      attrNullExpire: (row) => (row.attr.expireTime = null),
      attrNoCreateTime: (row) => delete row.attr.createTime,
      attrBadCreateTime: (row) => (row.attr.createTime = "2026-02-30T00:00:00Z"),
      attrNoEtag: (row) => delete row.attr.etag,
      attrBadEtag: (row) => (row.attr.etag = "with space"),
      attrExtra: (row) => (row.attr.payload = "x"),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      editRow(world, desired, edit);
      assert.equal(await read(world, desired), undefined, name);
      assert.ok(!world.calls.some(({ url }) => url.startsWith("https://secretmanager")), name);
    }
  });

  test("requires the live secret to be the recorded, owned and plain one", async () => {
    const cases = {
      recreated: (secret) => (secret.createTime = "2026-12-02T00:00:00Z"),
      patched: (secret) => (secret.etag = '"16ffffffffffff"'),
      projectId: (secret) => (secret.name = secret.name.replace(projectNumber, project)),
      otherName: (secret) => (secret.name = secret.name.replace(/wp-[0-9a-f]{6}-17/, "wp-000000-1")),
      automatic: (secret) => (secret.replication = { automatic: {} }),
      region: (secret) => (secret.replication.userManaged.replicas[0].location = "us-central1"),
      twoReplicas: (secret) => secret.replication.userManaged.replicas.push({ location: "europe-west4" }),
      kms: (secret) => (secret.replication.userManaged.replicas[0].customerManagedEncryption = { kmsKeyName: "k" }),
      unowned: (secret) => (secret.labels = {}),
      noLabels: (secret) => delete secret.labels,
      otherStack: (secret) => (secret.labels["alchemy-stack"] = "otherstack"),
      otherStage: (secret) => (secret.labels["alchemy-stage"] = "wp-000000-1"),
      otherId: (secret) => (secret.labels["alchemy-id"] = "previewenvironmentdatabasesecretaccessorapi"),
      userLabel: (secret) => (secret.labels.team = "x"),
      expireTime: (secret) => (secret.expireTime = "2027-01-01T00:00:00Z"),
      ttl: (secret) => (secret.ttl = "86400s"),
      rotation: (secret) => (secret.rotation = { rotationPeriod: "3600s", nextRotationTime: "2027-01-01T00:00:00Z" }),
      topics: (secret) => (secret.topics = [{ name: "projects/x/topics/y" }]),
      aliases: (secret) => (secret.versionAliases = { current: "1" }),
      annotations: (secret) => (secret.annotations = { owner: "x" }),
      destroyTtl: (secret) => (secret.versionDestroyTtl = "86400s"),
      secretKms: (secret) => (secret.customerManagedEncryption = { kmsKeyName: "k" }),
      tags: (secret) => (secret.tags = { "tagKeys/1": "tagValues/1" }),
      noEtag: (secret) => delete secret.etag,
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      edit(world.secrets.get(secretIdOf(desired)));
      assert.equal(await read(world, desired), undefined, name);
    }
  });

  test("never adopts another PR's secret", async () => {
    const world = sandbox();
    const mine = desiredFor(17);
    world.deploy(desiredFor(170));
    assert.equal(await read(world, mine), undefined);

    // Another PR's row and secret copied under this PR's key still fail.
    const copied = sandbox();
    const theirs = desiredFor(170);
    copied.putObject(keyOf(mine), rowFor(theirs));
    copied.secrets.set(secretIdOf(mine), secretFor(theirs));
    assert.equal(await read(copied, mine), undefined);
  });

  test("never throws or leaks provider errors, bodies or tokens", async () => {
    const { world, desired } = deployed();
    const leak = "provider-secret-message";
    const failures = [
      async () => {
        throw new Error(`${leak} ${accessToken}`);
      },
      async () => new Response(`{"error":"${leak}"}`, { status: 500 }),
      async () => new Response(`{"error":"${leak}"}`, { status: 403 }),
      async () => new Response("not json", { status: 200 }),
      async () => Response.json([], { status: 200 }),
      async () => Response.json({ error: { code: 404, status: "UNAVAILABLE", message: leak } }, { status: 404 }),
      async () => new Response(null, { status: 302, headers: { Location: "https://example.com" } }),
      async () => ({ status: 200, json: async () => ({}) }),
      async () =>
        new Response("x".repeat(16), { status: 200, headers: { "content-length": String(2 * 1024 * 1024) } }),
    ];
    for (const failure of failures) {
      for (const origin of ["https://storage", "https://secretmanager"]) {
        const request = (input, options) =>
          String(input).startsWith(origin) ? failure(input, options) : world.request(input, options);
        assert.equal(await read(world, desired, { request }), undefined);
      }
    }
    const throwingNow = () => {
      throw new Error(leak);
    };
    world.putObject(leaseOf(desired), { token: "deploy", expiresAt: 0 });
    assert.equal(await read(world, desired, { now: throwingNow }), undefined);
  });
});
