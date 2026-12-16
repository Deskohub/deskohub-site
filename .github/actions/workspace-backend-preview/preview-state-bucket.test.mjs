import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { observePreviewStateBucket, previewStateBucketCreation } from "./preview-state-bucket.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const accessToken = "stub-access-token";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const bucketUrl = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
const iamUrl = `${bucketUrl}/iam?optionsRequestedPolicyVersion=3`;
const project = "deskohub-workspace-sandbox";

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** The bucket's own IAM policy as Google returns it, with every default binding. */
const bucketPolicy = (changes = {}) => ({
  kind: "storage#policy",
  resourceId: `projects/_/buckets/${bucket}`,
  version: 1,
  etag: "CAE=",
  bindings: [
    { role: "roles/storage.legacyBucketOwner", members: [`projectEditor:${project}`, `projectOwner:${project}`] },
    { role: "roles/storage.legacyBucketReader", members: [`projectViewer:${project}`] },
    { role: "roles/storage.legacyObjectOwner", members: [`projectEditor:${project}`, `projectOwner:${project}`] },
    { role: "roles/storage.legacyObjectReader", members: [`projectViewer:${project}`] },
  ],
  ...changes,
});

// Metadata reads get `respond`, policy reads get `policy`.
const recorder = (respond, policy = () => json(200, bucketPolicy())) => {
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url, init });
    return url === iamUrl ? policy() : respond();
  };
  return { calls, request };
};

const observe = async (respond, policy) => {
  const { calls, request } = recorder(respond, policy);
  return { state: await observePreviewStateBucket({ accessToken, request }), calls };
};

/** The metadata Google returns for the bucket that creation describes. */
const stateBucket = (changes = {}) => ({
  kind: "storage#bucket",
  selfLink: bucketUrl,
  id: bucket,
  name: bucket,
  projectNumber: "759037106024",
  generation: "1765880000000000",
  metageneration: "1",
  location: "EUROPE-WEST1",
  locationType: "region",
  storageClass: "STANDARD",
  etag: "CAE=",
  timeCreated: "2026-12-16T10:00:00.123Z",
  updated: "2026-12-16T10:00:00.123Z",
  versioning: { enabled: true },
  iamConfiguration: {
    bucketPolicyOnly: { enabled: true, lockedTime: "2027-03-16T10:00:00.123Z" },
    uniformBucketLevelAccess: { enabled: true, lockedTime: "2027-03-16T10:00:00.123Z" },
    publicAccessPrevention: "enforced",
  },
  softDeletePolicy: { retentionDurationSeconds: "604800", effectiveTime: "2026-12-16T10:00:00.123Z" },
  hierarchicalNamespace: { enabled: false },
  rpo: "DEFAULT",
  satisfiesPZS: false,
  satisfiesPZI: false,
  ...changes,
});

const without = (key) => {
  const { [key]: _, ...rest } = stateBucket();
  return rest;
};

const missingBucket = () => ({
  error: {
    code: 404,
    message: "The specified bucket does not exist.",
    errors: [{ message: "The specified bucket does not exist.", domain: "global", reason: "notFound" }],
  },
});

describe("previewStateBucketCreation", () => {
  test("describes the exact buckets.insert for the sandbox state bucket", () => {
    assert.deepEqual(previewStateBucketCreation(), {
      url: "https://storage.googleapis.com/storage/v1/b?project=deskohub-workspace-sandbox&projection=noAcl",
      body: {
        name: bucket,
        location: "EUROPE-WEST1",
        storageClass: "STANDARD",
        versioning: { enabled: true },
        iamConfiguration: {
          uniformBucketLevelAccess: { enabled: true },
          publicAccessPrevention: "enforced",
        },
      },
    });
  });

  test("returns a fresh plain description each time", () => {
    const first = previewStateBucketCreation();
    first.body.iamConfiguration.publicAccessPrevention = "inherited";
    first.body.versioning.enabled = false;
    first.url = "https://example.invalid";
    const second = previewStateBucketCreation();
    assert.equal(second.body.iamConfiguration.publicAccessPrevention, "enforced");
    assert.equal(second.body.versioning.enabled, true);
    assert.match(second.url, /^https:\/\/storage\.googleapis\.com\//);
    assert.equal(Object.getPrototypeOf(second), Object.prototype);
    assert.doesNotThrow(() => structuredClone(second));
  });

  test("the bucket it describes reads back as present", async () => {
    const { body } = previewStateBucketCreation();
    const readBack = stateBucket();
    for (const [key, value] of Object.entries(body)) {
      if (key === "iamConfiguration") {
        assert.deepEqual(readBack.iamConfiguration.uniformBucketLevelAccess.enabled, value.uniformBucketLevelAccess.enabled);
        assert.equal(readBack.iamConfiguration.publicAccessPrevention, value.publicAccessPrevention);
      } else {
        assert.deepEqual(readBack[key], value);
      }
    }
    assert.equal((await observe(() => json(200, readBack))).state, "present");
  });
});

describe("observePreviewStateBucket", () => {
  test("sends one credential-bearing metadata GET, then one policy GET, and nothing else", async () => {
    for (const selfLink of [bucketUrl, `https://www.googleapis.com/storage/v1/b/${bucket}`]) {
      const { state, calls } = await observe(() => json(200, stateBucket({ selfLink })));
      assert.equal(state, "present");
      assert.deepEqual(calls.map(({ url }) => url), [`${bucketUrl}?projection=noAcl`, iamUrl]);
      for (const { init } of calls) {
        assert.equal(init.method, "GET");
        assert.equal(init.body, undefined);
        assert.equal(init.redirect, "error");
        assert.equal(init.headers.Authorization, `Bearer ${accessToken}`);
        assert.ok(init.signal instanceof AbortSignal);
      }
    }
  });

  test("reads no policy unless the metadata shows the matching bucket", async () => {
    for (const respond of [
      () => json(404, missingBucket()),
      () => json(200, stateBucket({ projectNumber: "1" })),
      () => json(500, {}),
    ]) {
      const { calls } = await observe(respond);
      assert.equal(calls.length, 1);
      assert.ok(!calls.some(({ url }) => url === iamUrl));
    }
  });

  test("accepts no bindings or only a subset of the default convenience bindings", async () => {
    const owners = (role) => ({ role, members: [`projectOwner:${project}`] });
    const policies = [
      bucketPolicy(),
      bucketPolicy({ bindings: [] }),
      (({ bindings: _, ...rest }) => rest)(bucketPolicy()),
      { version: 1, etag: "CAE=" },
      bucketPolicy({ version: 3 }),
      bucketPolicy({ bindings: [owners("roles/storage.legacyBucketOwner")] }),
      bucketPolicy({ bindings: [{ role: "roles/storage.legacyObjectReader", members: [`projectViewer:${project}`] }] }),
      bucketPolicy({ bindings: [owners("roles/storage.legacyObjectOwner"), owners("roles/storage.legacyObjectOwner")] }),
    ];
    for (const body of policies) {
      assert.equal((await observe(() => json(200, stateBucket()), () => json(200, body))).state, "present", JSON.stringify(body));
    }
  });

  test("reads any binding beyond the defaults or a doubtful policy as unknown", async () => {
    const binding = (role, member, extra = {}) => bucketPolicy({ bindings: [{ role, members: [member], ...extra }] });
    const policies = [
      binding(["roles/storage.legacyBucketOwner"], `projectOwner:${project}`),
      binding("roles/storage.objectAdmin", `projectOwner:${project}`),
      binding("roles/storage.objectAdmin", `serviceAccount:ci@${project}.iam.gserviceaccount.com`),
      binding("roles/storage.legacyBucketOwner", `serviceAccount:ci@${project}.iam.gserviceaccount.com`),
      binding("roles/storage.legacyBucketOwner", "user:someone@example.com"),
      binding("roles/storage.legacyObjectReader", "allUsers"),
      binding("roles/storage.legacyBucketReader", "allAuthenticatedUsers"),
      binding("roles/storage.legacyBucketOwner", "projectOwner:another-project"),
      binding("roles/storage.legacyBucketOwner", `projectViewer:${project}`),
      binding("roles/storage.legacyBucketReader", `projectEditor:${project}`),
      binding("roles/storage.legacyBucketOwner", `projectOwner:${project}`, {
        condition: { title: "t", expression: "request.time < timestamp('2030-01-01T00:00:00Z')" },
      }),
      binding("roles/storage.legacyBucketOwner", `projectOwner:${project}`, { extra: true }),
      bucketPolicy({ bindings: [{ role: "roles/storage.legacyBucketOwner", members: [] }] }),
      bucketPolicy({ bindings: [{ role: "roles/storage.legacyBucketOwner" }] }),
      bucketPolicy({ bindings: [{ members: [`projectOwner:${project}`] }] }),
      bucketPolicy({ bindings: [{ role: "roles/storage.legacyBucketOwner", members: `projectOwner:${project}` }] }),
      bucketPolicy({ bindings: [{ role: "roles/storage.legacyBucketOwner", members: [42] }] }),
      bucketPolicy({ bindings: [null] }),
      bucketPolicy({ bindings: {} }),
      bucketPolicy({ bindings: null }),
      bucketPolicy({ etag: undefined }),
      bucketPolicy({ etag: "" }),
      bucketPolicy({ etag: "not an etag" }),
      bucketPolicy({ version: 2 }),
      bucketPolicy({ version: "1" }),
      bucketPolicy({ version: undefined }),
      bucketPolicy({ kind: "storage#bucket" }),
      bucketPolicy({ resourceId: "projects/_/buckets/other" }),
      bucketPolicy({ resourceId: `projects/${project}/buckets/${bucket}` }),
      bucketPolicy({ auditConfigs: [] }),
      bucketPolicy({ nextPageToken: "partial" }),
      [],
      null,
      {},
    ];
    for (const body of policies) {
      assert.equal((await observe(() => json(200, stateBucket()), () => json(200, body))).state, "unknown", JSON.stringify(body));
    }
  });

  test("reads an unavailable policy as unknown without throwing", async () => {
    const answers = [
      () => json(403, { error: { code: 403, message: "denied" } }),
      () => json(404, missingBucket()),
      () => json(500, bucketPolicy()),
      () => json(302, bucketPolicy()),
      () => new Response("{", { status: 200 }),
      () => json(200, bucketPolicy(), { "Content-Length": String(2 * 1024 * 1024) }),
      () => undefined,
      () => {
        throw new Error(`connection reset for ${accessToken}`);
      },
      () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    ];
    for (const policy of answers) {
      const { state, calls } = await observe(() => json(200, stateBucket()), policy);
      assert.equal(state, "unknown");
      assert.equal(calls.length, 2);
    }
  });

  test("accepts Google's normal metadata variations", async () => {
    const variations = [
      without("softDeletePolicy"),
      without("hierarchicalNamespace"),
      without("rpo"),
      without("selfLink"),
      stateBucket({ selfLink: `https://www.googleapis.com/storage/v1/b/${bucket}` }),
      stateBucket({ softDeletePolicy: { retentionDurationSeconds: "0" } }),
      stateBucket({ iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "enforced" } }),
      stateBucket({ defaultEventBasedHold: false, billing: { requesterPays: false }, lifecycle: { rule: [] } }),
      stateBucket({ satisfiesPZS: true, metageneration: "7" }),
    ];
    for (const body of variations) {
      assert.equal((await observe(() => json(200, body))).state, "present", JSON.stringify(body));
    }
  });

  test("reads Cloud Storage's own not-found answer as absent", async () => {
    assert.equal((await observe(() => json(404, missingBucket()))).state, "absent");
  });

  test("never reads a generic or reshaped 404 as absent", async () => {
    const reshaped = [
      {},
      { error: { code: 404, message: "Not Found" } },
      { error: { code: 404, message: "Not Found", status: "NOT_FOUND" } },
      { error: { ...missingBucket().error, errors: [{ ...missingBucket().error.errors[0], reason: "forbidden" }] } },
      { error: { ...missingBucket().error, errors: [{ ...missingBucket().error.errors[0], domain: "usageLimits" }] } },
      { error: { ...missingBucket().error, code: 403 } },
      { error: { ...missingBucket().error, errors: [] } },
      { error: { ...missingBucket().error, errors: [...missingBucket().error.errors, ...missingBucket().error.errors] } },
      { error: { ...missingBucket().error, status: "NOT_FOUND" } },
      { ...missingBucket(), extra: true },
    ];
    for (const body of reshaped) {
      assert.equal((await observe(() => json(404, body))).state, "unknown", JSON.stringify(body));
    }
    const proxy = await observe(() => new Response("<html>Not Found</html>", { status: 404 }));
    assert.equal(proxy.state, "unknown");
    assert.equal((await observe(() => new Response(null, { status: 404 }))).state, "unknown");
  });

  test("never reads a not-found body on another status as absent", async () => {
    for (const status of [200, 403, 410, 500]) {
      assert.equal((await observe(() => json(status, missingBucket()))).state, "unknown", String(status));
    }
  });

  test("reads a bucket with the wrong identity or settings as unknown", async () => {
    const wrong = [
      { projectNumber: "1" },
      { projectNumber: 759037106024 },
      { name: "deskohub-workspace-sandbox-backend-preview-state" },
      { id: "other" },
      { selfLink: "https://storage.googleapis.com/storage/v1/b/other" },
      { selfLink: "https://www.googleapis.com/storage/v1/b/other" },
      { selfLink: `https://wrong.example/storage/v1/b/${bucket}` },
      { selfLink: `https://www.googleapis.com/storage/v1/b/${bucket}?projection=full` },
      { kind: "storage#object" },
      { location: "EU" },
      { location: "europe-west1" },
      { locationType: "dual-region" },
      { locationType: "multi-region" },
      { storageClass: "NEARLINE" },
      { versioning: { enabled: false } },
      { versioning: {} },
      { iamConfiguration: { uniformBucketLevelAccess: { enabled: false }, publicAccessPrevention: "enforced" } },
      { iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "inherited" } },
      { iamConfiguration: { uniformBucketLevelAccess: { enabled: true } } },
      { iamConfiguration: { bucketPolicyOnly: { enabled: false }, uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "enforced" } },
      { hierarchicalNamespace: { enabled: true } },
      { rpo: "ASYNC_TURBO" },
      { timeCreated: "yesterday" },
      { metageneration: 1 },
    ];
    for (const changes of wrong) {
      assert.equal((await observe(() => json(200, stateBucket(changes)))).state, "unknown", JSON.stringify(changes));
    }
    for (const key of ["kind", "name", "projectNumber", "location", "locationType", "storageClass", "versioning", "iamConfiguration"]) {
      assert.equal((await observe(() => json(200, without(key)))).state, "unknown", key);
    }
  });

  test("refuses policies that could block cleanup or expire state", async () => {
    const policies = [
      { retentionPolicy: { retentionPeriod: "60", effectiveTime: "2026-12-16T10:00:00Z" } },
      { retentionPolicy: { retentionPeriod: "60", isLocked: true } },
      { objectRetention: { mode: "Enabled" } },
      { defaultEventBasedHold: true },
      { lifecycle: { rule: [{ action: { type: "Delete" }, condition: { age: 30 } }] } },
      { lifecycle: { rule: [{ action: { type: "Delete" }, condition: { numNewerVersions: 1 } }] } },
      { lifecycle: { rule: [{ action: { type: "SetStorageClass", storageClass: "COLDLINE" }, condition: { age: 30 } }] } },
      { autoclass: { enabled: true } },
      { encryption: { defaultKmsKeyName: "projects/p/locations/europe-west1/keyRings/r/cryptoKeys/k" } },
      { billing: { requesterPays: true } },
      { softDeletePolicy: { retentionDurationSeconds: "forever" } },
      { labels: { owner: "someone" } },
      { cors: [{ origin: ["*"] }] },
      { website: { mainPageSuffix: "index.html" } },
      { logging: { logBucket: "other" } },
      { acl: [] },
      { owner: { entity: "project-owners-759037106024" } },
      { unexpectedFutureSetting: {} },
    ];
    for (const changes of policies) {
      assert.equal((await observe(() => json(200, stateBucket(changes)))).state, "unknown", JSON.stringify(changes));
    }
  });

  test("reads malformed or failed answers as unknown without throwing", async () => {
    const answers = [
      () => json(200, []),
      () => json(200, null),
      () => json(200, "present"),
      () => new Response("{", { status: 200 }),
      () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }),
      () => json(200, stateBucket(), { "Content-Length": String(2 * 1024 * 1024) }),
      () => json(403, { error: { code: 403, message: "denied" } }),
      () => json(401, {}),
      () => json(429, {}),
      () => json(500, {}),
      () => json(302, stateBucket()),
      () => ({ status: 200, json: async () => stateBucket() }),
      () => undefined,
      () => {
        throw new Error(`connection reset for ${accessToken}`);
      },
      () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    ];
    for (const respond of answers) {
      assert.equal((await observe(respond)).state, "unknown");
    }
  });

  test("refuses bad inputs before any request", async () => {
    const { calls, request } = recorder(() => json(200, stateBucket()));
    const inputs = [
      undefined,
      {},
      { request },
      { accessToken, request: "fetch" },
      { accessToken: "", request },
      { accessToken: "bad token", request },
      { accessToken: "x".repeat(4097), request },
      { accessToken: 42, request },
    ];
    for (const input of inputs) {
      assert.equal(await observePreviewStateBucket(input), "unknown");
    }
    assert.equal(await observePreviewStateBucket(null), "unknown");
    assert.equal(calls.length, 0);
  });

  test("keeps the credential out of its answer", async () => {
    const results = await Promise.all([
      observe(() => json(200, stateBucket())),
      observe(() => {
        throw new Error(accessToken);
      }),
    ]);
    for (const { state } of results) assert.doesNotMatch(state, new RegExp(accessToken));
  });
});
