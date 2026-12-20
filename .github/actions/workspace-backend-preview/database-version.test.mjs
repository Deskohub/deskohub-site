import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredPreviewEnvironment, previewDeploymentSecret } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import {
  isEmptyPreviewDatabase, readInitialDatabaseVersion, readInitialDeploymentVersion, readPreviewDatabaseAccess,
  readPreviewDatabaseVersion,
} from "./database-version.mjs";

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

const policyEtag = "BwYsynthetic0=";
const policyUrlFor = (environment) =>
  `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretOf(environment)}:getIamPolicy?options.requestedPolicyVersion=3`;
const memberOf = (environment, account) => `serviceAccount:${environment.resources.service_accounts[account]}`;
const accessBinding = (environment = desired, overrides = {}) => ({
  role: "roles/secretmanager.secretAccessor",
  members: [memberOf(environment, "api"), memberOf(environment, "worker")],
  ...overrides,
});
const policyBody = (overrides = {}, environment = desired) => ({
  version: 1,
  etag: policyEtag,
  bindings: [accessBinding(environment)],
  ...overrides,
});

const readAccess = (reply, overrides = {}) => {
  const reads = [];
  const result = readPreviewDatabaseAccess({
    desired,
    accessToken,
    request: async (input, init) => {
      reads.push([input, init]);
      return typeof reply === "function" ? reply(input, init) : reply;
    },
    ...overrides,
  });
  return result.then((value) => ({ value, reads }));
};

test("reads the database secret IAM policy once and returns only its etag", async () => {
  const { value, reads } = await readAccess(() => Response.json(policyBody()));
  assert.equal(value, policyEtag);
  assert.equal(reads.length, 1);
  const [input, init] = reads[0];
  assert.equal(input, policyUrlFor(desired));
  assert.ok(!input.includes(":access") && !input.includes("/versions"));
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "error");
  assert.equal(init.body, undefined);
  assert.deepEqual(init.headers, { Accept: "application/json", Authorization: `Bearer ${accessToken}` });
  assert.ok(init.signal instanceof AbortSignal);
});

test("accepts an omitted, 1 or 3 policy version and either member order", async () => {
  const reversed = accessBinding(desired, { members: [memberOf(desired, "worker"), memberOf(desired, "api")] });
  for (const body of [
    policyBody({ version: undefined }),
    policyBody({ version: 3 }),
    policyBody({ bindings: [reversed] }),
    policyBody({ etag: "x".repeat(256) }),
  ]) {
    const { value } = await readAccess(() => Response.json(body));
    assert.equal(value, body.etag, JSON.stringify(body));
  }
});

test("access inputs are checked before any request", async () => {
  const changed = structuredClone(desired);
  changed.resources.service_accounts.api = changed.resources.service_accounts["frontend-invoker"];
  for (const overrides of [
    { desired: undefined },
    { desired: changed },
    { desired: { ...desired, environment_id: desiredFor(43).environment_id } },
    { accessToken: "" },
    { accessToken: "bad token" },
    { accessToken: 1 },
    { request: undefined },
  ]) {
    const { value, reads } = await readAccess(() => Response.json(policyBody()), overrides);
    assert.equal(value, undefined);
    assert.equal(reads.length, 0);
  }
  assert.equal(await readPreviewDatabaseAccess(), undefined);
  assert.equal(await readPreviewDatabaseAccess(null), undefined);
  assert.equal(await readPreviewDatabaseAccess({ get desired() { throw new Error(); } }), undefined);
});

test("reads only the PR's own secret policy and accepts only its own accounts", async () => {
  const other = desiredFor(4);
  const own = await readAccess(() => Response.json(policyBody({}, other)), { desired: other });
  assert.equal(own.reads[0][0], policyUrlFor(other));
  assert.equal(own.value, policyEtag);
  for (const sibling of [desiredFor(4), desiredFor(420)]) {
    const { value } = await readAccess(() => Response.json(policyBody({}, sibling)));
    assert.equal(value, undefined);
  }
  const mixed = accessBinding(desired, { members: [memberOf(desired, "api"), memberOf(other, "worker")] });
  const { value } = await readAccess(() => Response.json(policyBody({ bindings: [mixed] })));
  assert.equal(value, undefined);
});

test("refuses any policy that grants anything beyond exactly the runtime accessor binding", async () => {
  const api = memberOf(desired, "api");
  const worker = memberOf(desired, "worker");
  const account = desired.resources.service_accounts.api;
  for (const overrides of [
    { bindings: [] },
    { bindings: undefined },
    { bindings: {} },
    { bindings: [accessBinding(), accessBinding()] },
    { bindings: [accessBinding(), { role: "roles/secretmanager.viewer", members: [api] }] },
    { bindings: [accessBinding(desired, { role: "roles/secretmanager.admin" })] },
    { bindings: [accessBinding(desired, { role: "roles/owner" })] },
    { bindings: [accessBinding(desired, { role: undefined })] },
    { bindings: [accessBinding(desired, { condition: { title: "t", expression: "true" } })] },
    { bindings: [accessBinding(desired, { condition: null })] },
    { bindings: [accessBinding(desired, { extra: 1 })] },
    { bindings: [accessBinding(desired, { members: [api] })] },
    { bindings: [accessBinding(desired, { members: [worker] })] },
    { bindings: [accessBinding(desired, { members: [api, api] })] },
    { bindings: [accessBinding(desired, { members: [api, worker, worker] })] },
    { bindings: [accessBinding(desired, { members: [api, worker, "allUsers"] })] },
    { bindings: [accessBinding(desired, { members: [api, worker, "allAuthenticatedUsers"] })] },
    { bindings: [accessBinding(desired, { members: [api, "allUsers"] })] },
    { bindings: [accessBinding(desired, { members: [api, memberOf(desired, "frontend-invoker")] })] },
    { bindings: [accessBinding(desired, { members: [`user:${account}`, worker] })] },
    { bindings: [accessBinding(desired, { members: [account, worker] })] },
    { bindings: [accessBinding(desired, { members: [`deleted:${api}?uid=1`, worker] })] },
    { bindings: [accessBinding(desired, { members: [`${api} `, worker] })] },
    { bindings: [accessBinding(desired, { members: [api, 7] })] },
    { bindings: [accessBinding(desired, { members: {} })] },
    { bindings: [accessBinding(desired, { members: undefined })] },
    { bindings: [null] },
    { auditConfigs: [{ service: "allServices" }] },
    { extra: true },
    { version: 2 },
    { version: "1" },
    { version: null },
    { etag: undefined },
    { etag: "" },
    { etag: "x".repeat(257) },
    { etag: "with space" },
    { etag: "line\nbreak" },
    { etag: 7 },
  ]) {
    const { value } = await readAccess(() => Response.json(policyBody(overrides)));
    assert.equal(value, undefined, JSON.stringify(overrides));
  }
});

test("a provider error, redirect, oversized or malformed policy response is doubt", async () => {
  const redirected = Response.json(policyBody());
  Object.defineProperty(redirected, "redirected", { value: true });
  for (const reply of [
    redirected,
    null,
    policyBody(),
    new Response(JSON.stringify(policyBody()), { status: 201 }),
    new Response(null, { status: 403 }),
    new Response(null, { status: 404 }),
    Response.json({ error: { code: 500, message: "synthetic" } }, { status: 500 }),
    new Response(new Uint8Array([255])),
    new Response("not json"),
    Response.json([policyBody()]),
    Response.json(policyEtag),
    new Response(" ".repeat(64 * 1024) + JSON.stringify(policyBody())),
    new Response(JSON.stringify(policyBody()), { headers: { "content-length": String(1024 * 1024) } }),
  ]) {
    const { value } = await readAccess(() => reply);
    assert.equal(value, undefined);
  }
  const { value } = await readAccess(() => {
    throw new Error(`synthetic failure ${accessToken}`);
  });
  assert.equal(value, undefined);
});

test("the access reader leaks neither the token, accounts nor provider text", async () => {
  const { value } = await readAccess(() => Response.json(policyBody()));
  assert.equal(typeof value, "string");
  for (const fragment of [accessToken, secretOf(desired), projectNumber, project, desired.resources.service_accounts.api, "secretAccessor"]) {
    assert.ok(!value.includes(fragment), fragment);
  }
  const failed = await readAccess(() => Response.json({ error: { message: `denied ${accessToken}` } }, { status: 403 }));
  assert.equal(failed.value, undefined);
});

const listingUrlFor = (environment) =>
  `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretOf(environment)}/versions` +
  "?pageSize=1&fields=versions%28name%29%2CnextPageToken";
const listedVersion = (environment = desired, version = "1") => ({
  name: `projects/${projectNumber}/secrets/${secretOf(environment)}/versions/${version}`,
});

const checkEmpty = (reply, overrides = {}) => {
  const reads = [];
  const result = isEmptyPreviewDatabase({
    desired,
    accessToken,
    request: async (input, init) => {
      reads.push([input, init]);
      return typeof reply === "function" ? reply(input, init) : reply;
    },
    ...overrides,
  });
  return result.then((value) => ({ value, reads }));
};

test("lists the database secret's versions once by metadata and finds an empty listing", async () => {
  for (const body of [{}, { versions: [] }]) {
    const { value, reads } = await checkEmpty(() => Response.json(body));
    assert.equal(value, true, JSON.stringify(body));
    assert.equal(reads.length, 1);
    const [input, init] = reads[0];
    assert.equal(input, listingUrlFor(desired));
    const url = new URL(input);
    assert.equal(url.pathname, `/v1/projects/${project}/secrets/${secretOf(desired)}/versions`);
    assert.deepEqual([...url.searchParams], [["pageSize", "1"], ["fields", "versions(name),nextPageToken"]]);
    assert.ok(!input.includes(":access") && !url.searchParams.has("filter"));
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.deepEqual(init.headers, { Accept: "application/json", Authorization: `Bearer ${accessToken}` });
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("lists each PR's own secret, even for concurrent PRs at the same head", async () => {
  const [first, second] = [desiredFor(42), desiredFor(43)];
  assert.equal(first.head_sha, second.head_sha);
  const checks = await Promise.all([first, second].map((environment) =>
    checkEmpty(() => Response.json({}), { desired: environment })));
  assert.deepEqual(checks.map(({ reads }) => reads.map(([input]) => input)), [[listingUrlFor(first)], [listingUrlFor(second)]]);
  assert.notEqual(listingUrlFor(first), listingUrlFor(second));
  assert.deepEqual(checks.map(({ value }) => value), [true, true]);
});

test("emptiness inputs are checked before any request", async () => {
  const changed = structuredClone(desired);
  changed.resources.project = "deskohub-workspace-production";
  for (const overrides of [
    { desired: undefined },
    { desired: null },
    { desired: changed },
    { desired: { ...desired, environment_id: desiredFor(43).environment_id } },
    { accessToken: undefined },
    { accessToken: "" },
    { accessToken: "bad token" },
    { accessToken: 1 },
    { request: undefined },
    { request: "fetch" },
  ]) {
    const { value, reads } = await checkEmpty(() => Response.json({}), overrides);
    assert.equal(value, false);
    assert.equal(reads.length, 0);
  }
  assert.equal(await isEmptyPreviewDatabase(), false);
  assert.equal(await isEmptyPreviewDatabase(null), false);
  assert.equal(await isEmptyPreviewDatabase({ get desired() { throw new Error(); } }), false);
});

test("any listed version, a next page or an unexpected envelope is not empty", async () => {
  for (const body of [
    { versions: [listedVersion()] },
    { versions: [{ ...listedVersion(), state: "DISABLED" }] },
    { versions: [{ ...listedVersion(), state: "DESTROYED" }] },
    { versions: [listedVersion(desiredFor(4))] },
    { versions: [{}] },
    { versions: [null] },
    { versions: [listedVersion()], nextPageToken: "next" },
    { versions: [], nextPageToken: "next" },
    { versions: [], nextPageToken: "" },
    { nextPageToken: "next" },
    { nextPageToken: "" },
    { versions: [], totalSize: 0 },
    { totalSize: 0 },
    { versions: null },
    { versions: {} },
    { versions: "" },
    { versions: undefined, extra: true },
    { error: { code: 404 } },
  ]) {
    const { value } = await checkEmpty(() => Response.json(body));
    assert.equal(value, false, JSON.stringify(body));
  }
});

test("a missing secret, provider error, redirect or malformed listing is not empty", async () => {
  const redirected = Response.json({});
  Object.defineProperty(redirected, "redirected", { value: true });
  for (const reply of [
    redirected,
    null,
    undefined,
    {},
    new Response("{}", { status: 201 }),
    new Response(null, { status: 204 }),
    new Response(null, { status: 403 }),
    new Response(null, { status: 404 }),
    Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 }),
    Response.json({ error: { code: 500, message: "synthetic" } }, { status: 500 }),
    new Response(""),
    new Response(new Uint8Array([255])),
    new Response("not json"),
    Response.json([]),
    Response.json(null),
    Response.json(0),
    new Response(" ".repeat(64 * 1024) + "{}"),
    new Response("{}", { headers: { "content-length": String(1024 * 1024) } }),
  ]) {
    const { value } = await checkEmpty(() => reply);
    assert.equal(value, false);
  }
  for (const failure of [
    () => { throw new Error(`synthetic failure ${accessToken}`); },
    () => Promise.reject(new DOMException("synthetic timeout", "TimeoutError")),
  ]) {
    const { value } = await checkEmpty(failure);
    assert.equal(value, false);
  }
});

test("the emptiness check returns only a boolean and leaks no access or response detail", async () => {
  const outcomes = await Promise.all([
    checkEmpty(() => Response.json({})),
    checkEmpty(() => Response.json({ versions: [listedVersion()] })),
    checkEmpty(() => Response.json({ error: { message: `denied ${accessToken}` } }, { status: 403 })),
    checkEmpty(() => { throw new Error(`synthetic failure ${accessToken}`); }),
  ]);
  assert.deepEqual(outcomes.map(({ value }) => value), [true, false, false, false]);
  for (const { value } of outcomes) {
    assert.equal(typeof value, "boolean");
    const serialized = JSON.stringify(value);
    for (const fragment of [accessToken, secretOf(desired), projectNumber, project, "denied", "synthetic"]) {
      assert.ok(!serialized.includes(fragment), fragment);
    }
  }
});

const initialListingUrlFor = (environment) =>
  `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${secretOf(environment)}/versions?pageSize=2`;
const initialBody = (overrides = {}, environment = desired, version = "1", parent = projectNumber) =>
  versionBody({ clientSpecifiedPayloadChecksum: true, ...overrides }, environment, version, parent);

const readInitial = (reply, overrides = {}) => {
  const reads = [];
  const result = readInitialDatabaseVersion({
    desired,
    accessToken,
    request: async (input, init) => {
      reads.push([input, init]);
      return typeof reply === "function" ? reply(input, init) : reply;
    },
    ...overrides,
  });
  return result.then((value) => ({ value, reads }));
};

test("lists the database secret once and returns its sole initial version", async () => {
  for (const body of [
    { versions: [initialBody()] },
    { versions: [initialBody({}, desired, "1", project)] },
    { versions: [initialBody()], totalSize: 1 },
  ]) {
    const { value, reads } = await readInitial(() => Response.json(body));
    assert.deepEqual(value, { version: "1", createTime, etag }, JSON.stringify(body));
    assert.deepEqual(Object.keys(value), ["version", "createTime", "etag"]);
    assert.equal(reads.length, 1);
    const [input, init] = reads[0];
    assert.equal(input, initialListingUrlFor(desired));
    const url = new URL(input);
    assert.deepEqual([...url.searchParams], [["pageSize", "2"]]);
    assert.ok(!input.includes(":access"));
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.deepEqual(init.headers, { Accept: "application/json", Authorization: `Bearer ${accessToken}` });
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("initial version inputs are checked before any request", async () => {
  const changed = structuredClone(desired);
  changed.resources.project = "deskohub-workspace-production";
  for (const overrides of [
    { desired: undefined },
    { desired: changed },
    { desired: { ...desired, environment_id: desiredFor(43).environment_id } },
    { accessToken: "" },
    { accessToken: "bad token" },
    { request: undefined },
  ]) {
    const { value, reads } = await readInitial(() => Response.json({ versions: [initialBody()] }), overrides);
    assert.equal(value, undefined);
    assert.equal(reads.length, 0);
  }
  assert.equal(await readInitialDatabaseVersion(), undefined);
  assert.equal(await readInitialDatabaseVersion({ get desired() { throw new Error(); } }), undefined);
});

test("any other history, a sibling secret or a later generation is not the initial version", async () => {
  for (const body of [
    {},
    { versions: [] },
    { versions: [initialBody({}, desired, "2")] },
    { versions: [initialBody({}, desired, "2"), initialBody()] },
    { versions: [initialBody(), initialBody({ state: "DISABLED" }, desired, "2")] },
    { versions: [initialBody()], nextPageToken: "next" },
    { versions: [initialBody()], nextPageToken: "" },
    { versions: [initialBody()], totalSize: 2 },
    { versions: [initialBody()], totalSize: "1" },
    { versions: [initialBody({}, desiredFor(4))] },
    { versions: [initialBody({}, desiredFor(420))] },
    { versions: [initialBody({ name: `projects/${projectNumber}/secrets/${desired.environment_id}-signing/versions/1` })] },
    { versions: [initialBody({}, desired, "1", "deskohub-workspace-production")] },
    { versions: [initialBody()], extra: true },
    { versions: initialBody() },
    { versions: [null] },
  ]) {
    const { value } = await readInitial(() => Response.json(body));
    assert.equal(value, undefined, JSON.stringify(body));
  }
});

test("the initial version must be enabled, regional and written with a client checksum", async () => {
  for (const overrides of [
    { clientSpecifiedPayloadChecksum: false },
    { clientSpecifiedPayloadChecksum: undefined },
    { clientSpecifiedPayloadChecksum: "true" },
    { state: "DISABLED" },
    { state: "DESTROYED" },
    { scheduledDestroyTime: "2026-12-16T11:00:00Z" },
    { payload: { data: "c2VjcmV0" } },
    { replicationStatus: { userManaged: { replicas: [{ location: "us-central1" }] } } },
    { replicationStatus: { automatic: {} } },
    { createTime: "2026-02-30T10:31:02Z" },
    { etag: "with space" },
    { unexpected: 1 },
  ]) {
    const { value } = await readInitial(() => Response.json({ versions: [initialBody(overrides)] }));
    assert.equal(value, undefined, JSON.stringify(overrides));
  }
});

test("a provider error, redirect or malformed listing is no initial version", async () => {
  const redirected = Response.json({ versions: [initialBody()] });
  Object.defineProperty(redirected, "redirected", { value: true });
  for (const reply of [
    redirected,
    null,
    { versions: [initialBody()] },
    new Response(JSON.stringify({ versions: [initialBody()] }), { status: 201 }),
    new Response(null, { status: 404 }),
    Response.json({ error: { code: 500, message: "synthetic" } }, { status: 500 }),
    new Response(new Uint8Array([255])),
    new Response(" ".repeat(64 * 1024) + JSON.stringify({ versions: [initialBody()] })),
  ]) {
    const { value } = await readInitial(() => reply);
    assert.equal(value, undefined);
  }
  const { value } = await readInitial(() => {
    throw new Error(`synthetic failure ${accessToken}`);
  });
  assert.equal(value, undefined);
});

const deploymentId = "dpl_retiring42";
const deploymentSecretId = (environment = desired, id = deploymentId) =>
  previewDeploymentSecret(environment.environment_id, id).secretId;
const deploymentBase = (environment = desired, id = deploymentId) =>
  `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${deploymentSecretId(environment, id)}`;
const deploymentVersionBody = (overrides = {}, environment = desired, id = deploymentId, version = "1") => ({
  ...initialBody({}, environment, version),
  name: `projects/${projectNumber}/secrets/${deploymentSecretId(environment, id)}/versions/${version}`,
  ...overrides,
});

const readDeployment = (replies, overrides = {}) => {
  const reads = [];
  const result = readInitialDeploymentVersion({
    desired,
    deploymentId,
    accessToken,
    request: async (input, init) => {
      reads.push([input, init]);
      const reply = replies[reads.length - 1];
      return typeof reply === "function" ? reply(input, init) : reply;
    },
    ...overrides,
  });
  return result.then((value) => ({ value, reads }));
};
const listed = (body = { versions: [deploymentVersionBody()] }) => () => Response.json(body);
const pointed = (body = deploymentVersionBody()) => () => Response.json(body);

test("reads a deployment's sole initial version by one listing and one point read, by metadata only", async () => {
  const { value, reads } = await readDeployment([listed(), pointed()]);
  assert.deepEqual(value, { version: "1", createTime, etag });
  assert.deepEqual(reads.map(([input]) => input), [`${deploymentBase()}/versions?pageSize=2`, `${deploymentBase()}/versions/1`]);
  for (const [input, init] of reads) {
    assert.ok(!input.includes(":access") && !input.includes("getIamPolicy"));
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
  }
});

test("a deployment version needs the listing and the point read to agree on one checksummed version 1", async () => {
  for (const [name, replies] of Object.entries({
    "a second listed version": [listed({ versions: [deploymentVersionBody(), deploymentVersionBody({}, desired, deploymentId, "2")] })],
    "only a later version": [listed({ versions: [deploymentVersionBody({}, desired, deploymentId, "2")] })],
    "a next page": [listed({ versions: [deploymentVersionBody()], nextPageToken: "next" })],
    "an empty listing": [listed({})],
    "another deployment's version": [listed({ versions: [deploymentVersionBody({}, desired, "dpl_other42")] })],
    "the database secret's version": [listed({ versions: [initialBody()] })],
    "no client checksum": [listed({ versions: [deploymentVersionBody({ clientSpecifiedPayloadChecksum: false })] })],
    "a point read with another etag": [listed(), pointed(deploymentVersionBody({ etag: '"other"' }))],
    "a point read with another creation time": [listed(), pointed(deploymentVersionBody({ createTime: "2026-12-15T10:31:03Z" }))],
    "a disabled point read": [listed(), pointed(deploymentVersionBody({ state: "DISABLED" }))],
    "a point read carrying a payload": [listed(), pointed(deploymentVersionBody({ payload: { data: "c2VjcmV0" } }))],
    "a missing point read": [listed(), () => new Response(null, { status: 404 })],
    "a throwing transport": [() => { throw new Error(`synthetic ${accessToken}`); }],
  })) {
    const { value } = await readDeployment(replies);
    assert.equal(value, undefined, name);
  }
});

test("deployment version inputs are checked before any request", async () => {
  for (const overrides of [
    { deploymentId: undefined },
    { deploymentId: "" },
    { deploymentId: "https://workspace-pr42.vercel.app" },
    { desired: undefined },
    { accessToken: "bad token" },
    { request: undefined },
  ]) {
    const { value, reads } = await readDeployment([listed(), pointed()], overrides);
    assert.equal(value, undefined, JSON.stringify(overrides));
    assert.equal(reads.length, 0, JSON.stringify(overrides));
  }
  assert.equal(await readInitialDeploymentVersion(), undefined);
});
