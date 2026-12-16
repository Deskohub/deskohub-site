import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { approvalStorage } from "./approval-storage.test-utils.mjs";
import { frontendFederation, googleNotFound } from "./frontend-access.test-utils.mjs";
import { initializePreviewApprovals } from "./initial-approval-record.mjs";

// A synthetic sandbox and Cloud Storage. Every value is a stub; nothing here
// reaches Google.
const operatorAccessToken = "stub-operator-token";
const projectId = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const projectUrl = `https://cloudresourcemanager.googleapis.com/v3/projects/${projectNumber}`;
const bucket = `${projectId}-preview-environments-state`;
const bucketUrl = `https://storage.googleapis.com/storage/v1/b/${bucket}`;
const uploadUrl = `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o`;
const key = "preview-approvals/v1/1015951989.json";
const emptyRecord = JSON.stringify({ schema: "workspace-preview-approvals/v1", repository_id: "1015951989", approvals: [] });
const providerSecret = "provider-detail-never-reported";

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/**
 * A verified sandbox whose state bucket holds object versions of `key`. Each
 * version is `{ generation, bytes, state }`, with state `live`, `noncurrent`
 * or `soft-deleted`. Listings are complete and unpaged. Hooks may change the
 * world on the n-th sandbox inspection or answer the upload themselves.
 */
const world = (hooks = {}) => {
  const federation = frontendFederation();
  const calls = [];
  const { put, versions, listing, object, upload } = approvalStorage({ bucket, key, hooks });
  const state = {
    project: { name: `projects/${projectNumber}`, projectId, state: "ACTIVE" },
    policy: { etag: "CAESAA==", version: 1 },
    bucket: {
      kind: "storage#bucket", projectNumber, id: bucket, name: bucket, locationType: "region",
      location: "EUROPE-WEST1", storageClass: "STANDARD", versioning: { enabled: true },
      iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "enforced" },
    },
    bucketPolicy: {
      kind: "storage#policy", resourceId: `projects/_/buckets/${bucket}`, version: 1, etag: "CAE=",
      bindings: [
        { role: "roles/storage.legacyBucketOwner", members: [`projectEditor:${projectId}`, `projectOwner:${projectId}`] },
        { role: "roles/storage.legacyObjectReader", members: [`projectViewer:${projectId}`] },
      ],
    },
    put, versions,
    inspections: 0,
    calls,
  };
  state.request = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.Authorization, `Bearer ${operatorAccessToken}`);
    const path = url.origin + url.pathname;
    if (init.method === "GET") {
      if (path === projectUrl) {
        state.inspections++;
        hooks.inspection?.(state.inspections, state);
        return json(state.project);
      }
      if (path === bucketUrl) return json(state.bucket);
      if (path === `${bucketUrl}/iam`) return json(state.bucketPolicy);
      if (path === `${bucketUrl}/o`) return listing(url);
      if (path === `${bucketUrl}/o/${encodeURIComponent(key)}`) return object(url);
      if (url.origin === "https://iam.googleapis.com") return federation.request(input, init);
      return googleNotFound();
    }
    if (init.method === "POST" && path === `${projectUrl}:getIamPolicy`) return json(state.policy);
    if (init.method === "POST" && path === uploadUrl) return upload(url, init);
    return json({ error: { code: 405, message: providerSecret } }, 405);
  };
  state.run = (input = {}) => initializePreviewApprovals({ operatorAccessToken, request: state.request, ...input });
  state.uploads = () => calls.filter(({ url, init }) => init.method === "POST" && url.origin + url.pathname === uploadUrl);
  state.writes = () => calls.filter(({ url, init }) => init.method !== "GET" && !url.pathname.endsWith(":getIamPolicy"));
  state.objectReads = () => calls.filter(({ url }) => url.pathname.startsWith(`/storage/v1/b/${bucket}/o`));
  return state;
};

/** No credential, policy or provider message appears in a result. */
const assertQuiet = (result) => {
  assert.deepEqual(Object.keys(result).sort(), result.state === "refused" ? ["reason", "state"] : ["state"]);
  if (result.state === "refused") assert.match(result.reason, /^[a-z][a-z0-9-]{0,63}$/);
  for (const secret of [operatorAccessToken, providerSecret, "roles/", "projectOwner", "allUsers"]) {
    assert.ok(!JSON.stringify(result).includes(secret));
  }
};

const enqueuerGrant = (state) => {
  state.policy = { ...state.policy, bindings: [{ role: "roles/cloudtasks.enqueuer", members: ["allUsers"] }] };
};

describe("the owner's one-time empty approval record", () => {
  test("creates exactly the empty set once, between three verified inspections", async () => {
    const sandbox = world();
    assert.deepEqual(await sandbox.run(), { state: "initialized" });
    assert.equal(sandbox.inspections, 3);
    const [upload, ...others] = sandbox.uploads();
    assert.equal(others.length, 0);
    assert.equal(upload.url.searchParams.get("ifGenerationMatch"), "0");
    assert.equal(new TextDecoder().decode(upload.init.body), emptyRecord);
    assert.ok(!new TextDecoder().decode(upload.init.body).includes(operatorAccessToken));
    assert.deepEqual(sandbox.versions.map(({ bytes, state }) => ({ bytes, state })), [{ bytes: emptyRecord, state: "live" }]);

    // The sandbox is verified before any object read, again before the
    // upload, and once more before the readback.
    const order = sandbox.calls.map(({ url, init }) =>
      url.origin + url.pathname === projectUrl ? "inspect" : init.method === "POST" && url.pathname.startsWith("/upload/") ? "upload" : undefined
    ).filter(Boolean);
    assert.deepEqual(order, ["inspect", "inspect", "upload", "inspect"]);
    const firstObjectRead = sandbox.calls.findIndex(({ url }) => url.pathname.startsWith(`/storage/v1/b/${bucket}/o`));
    assert.ok(firstObjectRead > sandbox.calls.findIndex(({ url }) => url.origin + url.pathname === projectUrl));
    const lastCall = sandbox.calls.at(-1);
    assert.equal(lastCall.url.searchParams.get("alt"), "media");
  });

  test("a second run refuses and never replaces the record", async () => {
    const sandbox = world();
    assert.deepEqual(await sandbox.run(), { state: "initialized" });
    const result = await sandbox.run();
    assert.deepEqual(result, { state: "refused", reason: "history-present" });
    assert.equal(sandbox.uploads().length, 1);
    assert.equal(sandbox.versions.length, 1);
  });

  test("invalid input makes no request", async () => {
    const sandbox = world();
    for (const input of [
      { operatorAccessToken: undefined }, { operatorAccessToken: "" }, { operatorAccessToken: "a b" },
      { operatorAccessToken: 42 }, { request: undefined }, { request: "fetch" },
    ]) {
      const result = await sandbox.run(input);
      assert.deepEqual(result, { state: "refused", reason: "invalid-input" });
    }
    assert.deepEqual(await initializePreviewApprovals(), { state: "refused", reason: "invalid-input" });
    assert.deepEqual(sandbox.calls, []);
  });

  test("an unverified sandbox stops before any object is read or written", async () => {
    for (const change of [
      (state) => { state.project = { ...state.project, state: "DELETE_REQUESTED" }; },
      (state) => { state.bucket = { ...state.bucket, versioning: { enabled: false } }; },
      (state) => { state.bucket = { ...state.bucket, projectNumber: "1" }; },
      enqueuerGrant,
      (state) => { delete state.policy.etag; },
    ]) {
      const sandbox = world();
      change(sandbox);
      const result = await sandbox.run();
      assertQuiet(result);
      assert.deepEqual(result, { state: "refused", reason: "sandbox-unverified" });
      assert.deepEqual(sandbox.objectReads(), []);
      assert.deepEqual(sandbox.writes(), []);
    }
    const failing = world();
    const request = async () => { throw new Error(providerSecret); };
    const result = await failing.run({ request });
    assert.deepEqual(result, { state: "refused", reason: "sandbox-unverified" });
  });

  test("an existing or earlier record is never created over, repaired or recovered", async () => {
    for (const versions of [
      [{ state: "live", bytes: emptyRecord }],
      [{ state: "live", bytes: JSON.stringify({ unexpected: true }) }],
      [{ state: "noncurrent", bytes: emptyRecord }],
      [{ state: "soft-deleted", bytes: emptyRecord }],
      [{ state: "noncurrent", bytes: emptyRecord }, { state: "soft-deleted", bytes: emptyRecord }],
    ]) {
      const sandbox = world();
      for (const version of versions) sandbox.put(version.bytes).state = version.state;
      const before = structuredClone(sandbox.versions);
      const result = await sandbox.run();
      assertQuiet(result);
      assert.equal(result.state, "refused");
      assert.deepEqual(sandbox.writes(), []);
      assert.deepEqual(sandbox.versions, before);
      assert.equal(sandbox.inspections, 1, "a refused history never asks for authorization");
    }
  });

  test("sandbox drift before the upload refuses without writing", async () => {
    for (const drift of [
      enqueuerGrant,
      (state) => { state.bucket = { ...state.bucket, versioning: { enabled: false } }; },
      (state) => { state.project = { ...state.project, projectId: "another" }; },
    ]) {
      const sandbox = world({ inspection: (count, state) => { if (count === 2) drift(state); } });
      const result = await sandbox.run();
      assert.deepEqual(result, { state: "refused", reason: "sandbox-changed" });
      assert.deepEqual(sandbox.writes(), []);
      assert.deepEqual(sandbox.versions, []);
    }
  });

  test("sandbox drift after the upload is reported, never undone or repaired", async () => {
    const sandbox = world({ inspection: (count, state) => { if (count === 3) enqueuerGrant(state); } });
    const result = await sandbox.run();
    assert.deepEqual(result, { state: "refused", reason: "sandbox-changed" });
    assert.equal(sandbox.uploads().length, 1);
    assert.equal(sandbox.writes().length, 1);
    assert.equal(sandbox.versions.length, 1);
  });

  test("a conflicting, failed or ambiguous upload is never retried or confirmed", async () => {
    for (const upload of [
      () => { throw new Error(providerSecret); },
      () => json({ error: { code: 412, message: providerSecret } }, 412),
      () => json({ error: { code: 503, message: providerSecret } }, 503),
      ({ apply }) => { apply(); return json({ error: { code: 503, message: providerSecret } }, 503); },
      ({ apply }) => { apply(); return json({}); },
      ({ apply }) => { const written = apply(); return json({ bucket, name: key, generation: `${written.generation}9` }); },
      ({ state }) => { state.put(emptyRecord); return json({ error: { code: 412 } }, 412); },
      ({ apply, state }) => {
        const written = apply();
        state.put(emptyRecord);
        return json({ bucket, name: key, generation: written.generation });
      },
      ({ apply }) => { const written = apply(); return Response.redirect(`https://example.invalid/${written.generation}`); },
    ]) {
      const sandbox = world({ upload });
      const result = await sandbox.run();
      assertQuiet(result);
      assert.equal(result.state, "refused");
      assert.equal(sandbox.uploads().length, 1);
      assert.equal(sandbox.writes().length, 1);
    }
  });

  test("a readback other than exactly the new empty set is refused", async () => {
    for (const replace of [
      (state, written) => { written.bytes = JSON.stringify({ schema: "workspace-preview-approvals/v1", repository_id: "1015951989" }); },
      (state, written) => { written.bytes = emptyRecord.replace("[]", "[{}]"); },
      (state, written) => {
        written.bytes = emptyRecord.replace("[]", JSON.stringify([{
          repository_id: "1015951989", pr_number: "7", head_sha: "a".repeat(40), head_ref: "feat/pr-7",
          vercel_deployment_id: "dpl_stub7", neon_project_id: "stub-project", neon_branch_id: "br-stub-7",
        }]));
      },
      (state) => { state.put(emptyRecord); },
    ]) {
      const sandbox = world({
        inspection: (count, state) => { if (count === 3) replace(state, state.versions.at(-1)); },
      });
      const result = await sandbox.run();
      assertQuiet(result);
      assert.equal(result.state, "refused");
      assert.equal(sandbox.uploads().length, 1);
    }
  });

  test("neither the sandbox command nor the approval writer can reach it", async () => {
    for (const path of [
      new URL("../../../packages/workspace-infrastructure/scripts/preview-sandbox.mjs", import.meta.url),
      new URL("./approval-record-write.mjs", import.meta.url),
      new URL("./approval-controller.mjs", import.meta.url),
    ]) {
      const source = await readFile(path, "utf8");
      assert.ok(!source.includes("initial-approval-record"), path.pathname);
      assert.ok(!source.includes("initializePreviewApprovals"), path.pathname);
    }
  });
});
