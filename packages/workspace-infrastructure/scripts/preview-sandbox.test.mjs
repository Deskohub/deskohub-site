import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  frontendFederation, googleNotFound,
} from "../../../.github/actions/workspace-backend-preview/frontend-access.test-utils.mjs";
import { runPreviewSandbox } from "./preview-sandbox.mjs";

const projectId = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const project = `projects/${projectNumber}`;
const resource = `https://cloudresourcemanager.googleapis.com/v3/${project}`;
const bucket = projectId + "-preview-environments-state";
const pool = project + "/locations/global/workloadIdentityPools/workspace-vercel-deployments";

const create = (what) => ["--create", what, "--project=" + projectId];
const code = "stub-access-token";
const empty = { bucket: "absent", federation: "absent", projectEnqueuers: "absent" };
const complete = { ...empty, bucket: "present", federation: "present" };

const expectedWrites = {
  bucket: `https://storage.googleapis.com/storage/v1/b?project=${projectId}&projection=noAcl`,
  pool: `https://iam.googleapis.com/v1/${project}/locations/global/workloadIdentityPools?workloadIdentityPoolId=workspace-vercel-deployments`,
  provider: `https://iam.googleapis.com/v1/${pool}/providers?workloadIdentityPoolProviderId=vercel`,
};

// Metadata from Google is the evidence. A successful POST alone proves nothing.
const sandbox = () => {
  const identity = frontendFederation();
  const calls = [];
  const writes = [];
  const world = {
    project: { name: project, projectId, state: "ACTIVE" },
    policy: { etag: "CAESAA==", version: 1 },
    bucket: undefined,
    // Cloud Storage's default convenience bindings for a new bucket.
    bucketPolicy: {
      kind: "storage#policy", resourceId: "projects/_/buckets/" + bucket, version: 1, etag: "CAE=",
      bindings: [
        { role: "roles/storage.legacyBucketOwner", members: [`projectEditor:${projectId}`, `projectOwner:${projectId}`] },
        { role: "roles/storage.legacyObjectReader", members: [`projectViewer:${projectId}`] },
      ],
    },
    bucketPolicyStatus: 200,
    pool: undefined,
    providers: {},
    tokenReads: 0,
    calls,
    writes,
  };
  const publish = (name, body) => {
    switch (name) {
      case "bucket":
        world.bucket = { kind: "storage#bucket", projectNumber, id: bucket, locationType: "region", ...body };
        return Response.json(world.bucket);
      case "pool":
        world.pool = { name: pool, state: "ACTIVE", ...body };
        break;
      case "provider":
        world.providers = { workloadIdentityPoolProviders: [{ name: pool + "/providers/vercel", state: "ACTIVE", ...body }] };
        break;
      default:
        throw new Error("Unrecognized create request");
    }
    const parents = { pool, provider: pool + "/providers/vercel" };
    const response = { pool: world.pool, provider: world.providers.workloadIdentityPoolProviders?.[0] }[name];
    return Response.json({ name: parents[name] + "/operations/op", done: true, response });
  };
  const request = async (input, init) => {
    const url = new URL(input);
    calls.push({ input, init });
    const path = url.origin + url.pathname;
    if (init.method === "GET") {
      if (path === resource) return Response.json(world.project);
      if (path === "https://storage.googleapis.com/storage/v1/b/" + bucket) {
        if (world.bucket) return Response.json(world.bucket);
        return Response.json({ error: {
          code: 404, message: "missing", errors: [{ message: "missing", domain: "global", reason: "notFound" }],
        } }, { status: 404 });
      }
      if (input === "https://storage.googleapis.com/storage/v1/b/" + bucket + "/iam?optionsRequestedPolicyVersion=3") {
        // Only a present bucket has a policy to read.
        if (!world.bucket) return Response.json({}, { status: 500 });
        return Response.json(world.bucketPolicy, { status: world.bucketPolicyStatus });
      }
      if (path === "https://iam.googleapis.com/v1/" + pool) return world.pool ? Response.json(world.pool) : googleNotFound();
      if (path === "https://iam.googleapis.com/v1/" + pool + "/providers") return Response.json(world.providers);
      return Response.json({}, { status: 500 });
    }
    if (input === resource + ":getIamPolicy" && init.method === "POST") return Response.json(world.policy);
    writes.push({ input, init });
    const name = Object.keys(expectedWrites).find((key) => expectedWrites[key] === input);
    return world.onWrite({ name, publish: () => publish(name, JSON.parse(init.body)) });
  };
  const auth = async () => { world.tokenReads++; return code; };
  world.run = (args, options = {}) => runPreviewSandbox(args, { auth, request, ...options });
  world.onWrite = ({ publish }) => publish();
  world.full = () => {
    publish("bucket", { name: bucket, location: "EUROPE-WEST1", storageClass: "STANDARD", versioning: { enabled: true },
      iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "enforced" } });
    world.pool = identity.pool;
    world.providers = identity.providers;
  };
  return world;
};

describe("the operator's dedicated preview sandbox resources", () => {
  test("invalid commands never authenticate, even when the target sounds plausible", async () => {
    const world = sandbox();
    for (const args of [
      [], ["--apply"], ["--check", "--create"], ["--check", "--project=" + projectId],
      ["--create", "bucket"], ["--create", "bucket", "--project=deskohub-workspace-production"],
      create("repository"), create("all"), create("constructor"), create("__proto__"), create("queue"), create("bucket "), [...create("pool"), "--force"],
    ]) assert.deepEqual(await world.run(args), { state: "refused", reason: "usage" });
    assert.equal(world.tokenReads, 0);
    assert.deepEqual(world.calls, []);
  });

  test("missing operator credentials or a mismatched project stop before resource inspection", async () => {
    const world = sandbox();
    for (const auth of [() => "a b", () => null, () => { throw new Error(code); }]) {
      assert.deepEqual(await world.run(["--check"], { auth }), { state: "refused", reason: "authentication" });
    }
    assert.equal(world.calls.length, 0);
    for (const change of [{ name: "projects/123" }, { projectId: "another" }, { state: "DELETE_REQUESTED" }]) {
      const wrong = sandbox();
      Object.assign(wrong.project, change);
      assert.deepEqual(await wrong.run(create("pool")), { state: "refused", reason: "sandbox-project" });
      assert.equal(wrong.calls.length, 1);
    }
  });

  test("only explicit single creates can change a missing setup, in the fixed sandbox", async () => {
    const world = sandbox();
    assert.deepEqual(await world.run(["--check"]), { state: "missing", resources: empty });
    assert.deepEqual(world.writes, []);
    assert.ok(!world.calls.some(({ input }) => input.includes(bucket + "/iam")), "an absent bucket has no policy read");
    assert.deepEqual(await world.run(create("provider")), { state: "refused", reason: "not-missing" });
    assert.deepEqual(world.writes, []);
    for (const target of ["bucket", "pool", "provider"]) {
      const previous = world.writes.length;
      assert.deepEqual(await world.run(create(target)), { state: "verified", resource: target });
      assert.deepEqual(await world.run(create(target)), { state: "refused", reason: "not-missing" });
      assert.equal(world.writes.length, previous + 1);
      const { input, init } = world.writes.at(-1);
      assert.equal(input, expectedWrites[target]);
      assert.equal(init.method, "POST");
      assert.equal(init.headers["Content-Type"], "application/json");
      assert.ok(!init.body.includes(code));
    }
    assert.deepEqual(await world.run(["--check"]), { state: "verified", resources: complete });
    assert.equal(world.writes.length, 3);
    for (const { init } of world.calls) {
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(init.headers.Authorization, "Bearer " + code);
    }
  });

  test("project-wide publishing, unreadable metadata and conflicts block even unrelated creates", async () => {
    for (const corrupt of [
      (w) => { w.policy.bindings = [{ role: "roles/cloudtasks.enqueuer", members: ["allUsers"] }]; },
      (w) => { delete w.policy.etag; },
      (w) => { w.bucket.projectNumber = "1"; },
      (w) => { w.bucketPolicy.bindings.push({ role: "roles/storage.objectAdmin", members: [`projectOwner:${projectId}`] }); },
      (w) => { w.bucketPolicy.bindings.push({ role: "roles/storage.legacyObjectReader", members: ["allUsers"] }); },
      (w) => { w.bucketPolicy.bindings[0].condition = { expression: "true" }; },
      (w) => { delete w.bucketPolicy.etag; },
      (w) => { w.bucketPolicyStatus = 403; },
      (w) => { w.pool.disabled = true; },
      (w) => { w.providers.nextPageToken = "partial"; },
    ]) {
      const world = sandbox();
      world.full();
      corrupt(world);
      const result = await world.run(["--check"]);
      assert.equal(result.state, "blocked");
      for (const secret of [code, "projectOwner", "allUsers", "roles/"]) assert.ok(!JSON.stringify(result).includes(secret));
      if (result.resources.bucket === "unknown") world.pool = undefined;
      else world.bucket = undefined;
      assert.equal((await world.run(create(world.bucket ? "pool" : "bucket"))).state, "blocked");
      assert.deepEqual(world.writes, []);
    }
  });

  test("never follows operation links, retries a POST or confirms a failed or ambiguous result", async () => {
    for (const reply of [
      () => { throw new Error(code); },
      () => new Response(code, { status: 409 }),
      () => Response.redirect("https://external.invalid"),
      () => Response.json({ error: { code: 403, message: code } }),
      () => Response.json({ name: "https://external.invalid" }),
      () => Response.json({ name: "operations/still-pending" }),
      () => Response.json({ name: pool + "/operations/o", done: true, response: { name: pool + "-other" } }),
      () => Response.json({ name: pool + "/operations/o", done: "false" }),
      () => Response.json({ name: pool + "/operations/o", done: false, response: {} }),
      () => Response.json({ name: pool + "/operations/o", done: true, error: {} }),
      () => Response.json({ name: pool + "/operations/o", done: true }),
      () => Response.json({ name: pool + "/operations/o", done: true, response: { name: pool } }),
      ({ publish }) => { publish(); return Response.json({ error: { code: 409 } }, { status: 409 }); },
      ({ publish }) => { publish(); return Response.json({}); },
    ]) {
      const world = sandbox();
      world.onWrite = reply;
      assert.deepEqual(await world.run(create("pool")), { state: "refused", reason: "create-unconfirmed" });
      assert.equal(world.writes.length, 1);
      assert.ok(!world.calls.some(({ input }) => input.includes("external.invalid")));
    }
  });

  test("an unfinished operation needs a later check and is never followed or resubmitted", async () => {
    for (const done of [undefined, false]) {
      const world = sandbox();
      world.onWrite = () => Response.json({ name: pool + "/operations/n-1", done });
      assert.deepEqual(await world.run(create("pool")), { state: "pending", resource: "pool" });
      assert.equal(world.writes.length, 1);
      assert.ok(!world.calls.some(({ input }) => input.includes("/operations/")));
      assert.deepEqual(await world.run(["--check"]), { state: "missing", resources: empty });
      world.pool = frontendFederation().pool;
      assert.deepEqual(await world.run(["--check"]), { state: "missing", resources: { ...empty, federation: "empty" } });
      assert.equal(world.writes.length, 1);
    }
  });

  test("rechecks the whole setup, even after an apparently successful write", async () => {
    for (const change of [
      (w) => { w.project.state = "DELETE_REQUESTED"; },
      (w) => { w.policy.bindings = [{ role: "roles/cloudtasks.enqueuer", members: ["allUsers"] }]; },
      (w) => { w.bucket = undefined; },
      (w) => { w.bucket.iamConfiguration.publicAccessPrevention = "inherited"; },
      (w) => { w.bucketPolicy.bindings.push({ role: "roles/storage.objectAdmin", members: [`projectOwner:${projectId}`] }); },
      (w) => { w.bucketPolicy.bindings.push({ role: "roles/storage.legacyBucketOwner", members: ["projectOwner:another-project"] }); },
      (w) => { w.bucketPolicyStatus = 500; },
      (w) => { w.pool = frontendFederation().pool; },
    ]) {
      const world = sandbox();
      world.onWrite = ({ publish }) => {
        const response = publish();
        change(world);
        return response;
      };
      assert.deepEqual(await world.run(create("bucket")), { state: "refused", reason: "create-unconfirmed" });
      assert.equal(world.writes.length, 1);
    }
  });
});
