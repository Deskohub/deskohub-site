import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPreviewDatabaseVersion } from "./database-version.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const accessToken = "stub-access-token";
const createTime = "2026-12-15T10:31:02.123456789Z";
const etag = '"16a1b2c3d4e5f6"';

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });
const desired = desiredFor(42);
const secretOf = (environment) => `${environment.environment_id}-database`;
const urlFor = (environment, version) =>
  `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretOf(environment)}/versions/${version}`;

const versionBody = (overrides = {}, environment = desired, version = "7", parent = projectNumber) => ({
  name: `projects/${parent}/secrets/${secretOf(environment)}/versions/${version}`,
  createTime,
  state: "ENABLED",
  replicationStatus: { userManaged: { replicas: [{ location: "europe-west1" }] } },
  etag,
  ...overrides,
});

const read = (reply, overrides = {}) => {
  const reads = [];
  const result = readPreviewDatabaseVersion({
    desired,
    version: "7",
    accessToken,
    request: async (input, init) => {
      reads.push([input, init]);
      return typeof reply === "function" ? reply(input, init) : reply;
    },
    ...overrides,
  });
  return result.then((value) => ({ value, reads }));
};

test("reads one exact version resource by metadata and returns only its creation time and etag", async () => {
  const { value, reads } = await read(() => Response.json(versionBody()));
  assert.deepEqual(value, { createTime, etag });
  assert.deepEqual(Object.keys(value), ["createTime", "etag"]);
  assert.equal(reads.length, 1);
  const [input, init] = reads[0];
  assert.equal(input, urlFor(desired, "7"));
  assert.ok(!input.includes(":access"));
  assert.equal(new URL(input).search, "");
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "error");
  assert.equal(init.body, undefined);
  assert.deepEqual(init.headers, { Accept: "application/json", Authorization: `Bearer ${accessToken}` });
  assert.ok(init.signal instanceof AbortSignal);
});

test("accepts the sandbox by project ID or number and the optional checksum flag", async () => {
  for (const body of [
    versionBody({}, desired, "7", project),
    versionBody({ clientSpecifiedPayloadChecksum: true }),
    versionBody({ clientSpecifiedPayloadChecksum: false }),
    versionBody({ createTime: "2026-12-15T10:31:02Z" }),
  ]) {
    const { value } = await read(() => Response.json(body));
    assert.deepEqual(value, { createTime: body.createTime, etag });
  }
});

test("invalid inputs make no request", async () => {
  const changed = structuredClone(desired);
  changed.resources.region = "us-central1";
  for (const overrides of [
    { desired: undefined },
    { desired: changed },
    { desired: { ...desired, environment_id: desiredFor(43).environment_id } },
    { version: 7 },
    { version: "07" },
    { version: "0" },
    { version: "latest" },
    { version: "7:access" },
    { version: "7/../8" },
    { version: "12345678901" },
    { accessToken: "" },
    { accessToken: "bad token" },
    { accessToken: 1 },
    { request: undefined },
  ]) {
    const { value, reads } = await read(() => Response.json(versionBody()), overrides);
    assert.equal(value, undefined);
    assert.equal(reads.length, 0);
  }
  assert.equal(await readPreviewDatabaseVersion(), undefined);
});

test("reads only the PR's own database secret, never another PR's", async () => {
  const other = desiredFor(4);
  const { reads } = await read(() => Response.json(versionBody({}, other)), { desired: other, version: "3" });
  assert.equal(reads[0][0], urlFor(other, "3"));
  for (const body of [
    versionBody({}, desiredFor(4)),
    versionBody({}, desiredFor(420)),
    versionBody({ name: `projects/${projectNumber}/secrets/${desired.environment_id}-signing/versions/7` }),
    versionBody({}, desired, "8"),
    versionBody({}, desired, "7", "deskohub-workspace-production"),
    versionBody({ name: `projects/${projectNumber}/secrets/${secretOf(desired)}/versions/7/` }),
    versionBody({ name: undefined }),
  ]) {
    const { value } = await read(() => Response.json(body));
    assert.equal(value, undefined);
  }
});

test("rejects a version that is not enabled, is destroyed or scheduled for destruction, or carries a payload", async () => {
  for (const overrides of [
    { state: "DISABLED" },
    { state: "DESTROYED" },
    { state: "STATE_UNSPECIFIED" },
    { state: undefined },
    { destroyTime: "2026-12-15T11:00:00Z" },
    { scheduledDestroyTime: "2026-12-16T11:00:00Z" },
    { payload: { data: "c3ludGhldGlj" } },
    { customerManagedEncryption: { kmsKeyVersionName: "k" } },
    { clientSpecifiedPayloadChecksum: "true" },
    { unexpected: 1 },
  ]) {
    const { value } = await read(() => Response.json(versionBody(overrides)));
    assert.equal(value, undefined, JSON.stringify(overrides));
  }
});

test("requires a valid UTC creation time and a bounded opaque etag", async () => {
  for (const overrides of [
    { createTime: undefined },
    { createTime: "" },
    { createTime: "2026-12-15T10:31:02+01:00" },
    { createTime: "2026-12-15 10:31:02Z" },
    { createTime: "2026-02-30T10:31:02Z" },
    { createTime: "2026-12-15T24:00:00Z" },
    { createTime: "2026-12-15T10:60:00Z" },
    { createTime: "2026-12-15T10:31:02.1234567890Z" },
    { createTime: "1969-12-31T23:59:59Z" },
    { createTime: 1765794662 },
    { etag: undefined },
    { etag: "" },
    { etag: "x".repeat(257) },
    { etag: "with space" },
    { etag: "line\nbreak" },
    { etag: 7 },
  ]) {
    const { value } = await read(() => Response.json(versionBody(overrides)));
    assert.equal(value, undefined, JSON.stringify(overrides));
  }
});

test("requires user-managed replication to the desired region alone", async () => {
  for (const replicationStatus of [
    undefined,
    {},
    { automatic: {} },
    { automatic: {}, userManaged: { replicas: [{ location: "europe-west1" }] } },
    { userManaged: { replicas: [] } },
    { userManaged: { replicas: [{ location: "europe-west1" }, { location: "europe-west4" }] } },
    { userManaged: { replicas: [{ location: "europe-west1" }, { location: "europe-west1" }] } },
    { userManaged: { replicas: [{ location: "us-central1" }] } },
    { userManaged: { replicas: [{ location: "europe-west1", customerManagedEncryption: {} }] } },
    { userManaged: { replicas: [{}] } },
    { userManaged: { replicas: {} } },
    { userManaged: {} },
    { userManaged: { replicas: [{ location: "europe-west1" }], extra: true } },
  ]) {
    const { value } = await read(() => Response.json(versionBody({ replicationStatus })));
    assert.equal(value, undefined, JSON.stringify(replicationStatus));
  }
});

test("a provider error, redirect or malformed response is doubt, never a version", async () => {
  const redirected = Response.json(versionBody());
  Object.defineProperty(redirected, "redirected", { value: true });
  for (const reply of [
    redirected,
    null,
    versionBody(),
    new Response(JSON.stringify(versionBody()), { status: 201 }),
    new Response(null, { status: 403 }),
    new Response(null, { status: 404 }),
    Response.json({ error: { code: 500, message: "synthetic" } }, { status: 500 }),
    new Response(new Uint8Array([255])),
    new Response("not json"),
    Response.json([versionBody()]),
    new Response(" ".repeat(64 * 1024) + JSON.stringify(versionBody())),
    new Response(JSON.stringify(versionBody()), { headers: { "content-length": String(1024 * 1024) } }),
  ]) {
    const { value } = await read(() => reply);
    assert.equal(value, undefined);
  }
  const { value } = await read(() => {
    throw new Error(`synthetic failure ${accessToken}`);
  });
  assert.equal(value, undefined);
});

test("leaks neither the token, the payload nor provider text", async () => {
  const body = versionBody({ payload: { data: "c2VjcmV0" } });
  const rejected = await read(() => Response.json(body));
  assert.equal(rejected.value, undefined);
  const { value } = await read(() => Response.json(versionBody()));
  const serialized = JSON.stringify(value);
  for (const fragment of [accessToken, "c2VjcmV0", secretOf(desired), projectNumber, project, "europe-west1"]) {
    assert.ok(!serialized.includes(fragment), fragment);
  }
});

test("invalid options cannot escape as a rejected read", async () => {
  assert.equal(await readPreviewDatabaseVersion(null), undefined);
  assert.equal(await readPreviewDatabaseVersion({ get desired() { throw new Error(); } }), undefined);
});
