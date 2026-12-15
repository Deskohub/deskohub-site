import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalRecordKey, approvalRecordSchema } from "./approval-record.mjs";
import { buildRecordKey, buildRecordSchema } from "./build-record.mjs";
import { observePreviewClosure } from "./closure-inventory.mjs";
import { previewQueueTopics } from "./queue-inventory.mjs";
import { accessToken, bucket, desiredFor, queueName, repositoryId, sandbox, sha } from "./queue.test-utils.mjs";
import { ownerId } from "./target.mjs";

const project = "stub-project";
const workflowId = "12345";
const repo = { id: repositoryId, owner: { id: ownerId, login: "Deskohub" }, full_name: "Deskohub/deskohub-site" };
const fixture = () => {
  const world = sandbox();
  const records = new Map();
  const pulls = new Map();
  const branches = new Map();
  const calls = [];
  const metadata = {
    accounts: [], secrets: [], services: [], revisions: [], tags: [],
    policy: { version: 1, etag: "AQID", bindings: [] },
  };
  const approvals = { schema: approvalRecordSchema, repository_id: String(repositoryId), approvals: [] };
  records.set(approvalRecordKey, { generation: "444", body: approvals });
  const add = (number, merged = false) => {
    const desired = desiredFor(number);
    world.deploy(desired);
    const pr = String(number);
    const ref = desired.branch.head_ref;
    const closed_at = "2026-12-01T10:00:00Z";
    const pull = {
      number, state: "closed", closed_at, merged, merged_at: merged ? closed_at : null,
      head: { ref, sha: sha("a"), repo }, base: { ref: "main", repo },
    };
    pulls.set(pr, pull);
    const row = {
      repository_id: String(repositoryId), pr_number: pr, head_ref: ref, head_sha: sha("a"),
      vercel_deployment_id: "dpl_stub" + pr, neon_project_id: project, neon_branch_id: "br-stub-" + pr,
    };
    approvals.approvals.push(row);
    const branch = {
      name: desired.branch.neon_branch_name, id: row.neon_branch_id,
      project_id: project, default: false, primary: false, current_state: "ready",
    };
    branches.set(branch.id, branch);
    const build = { generation: "123", body: {
      schema: buildRecordSchema, repository_id: String(repositoryId), environment_id: desired.environment_id,
      pr_number: pr, workflow_id: workflowId, owner: null,
    } };
    records.set(buildRecordKey(desired.environment_id), build);
    return { desired, row, branch, build, pull, queue: queueName(desired, previewQueueTopics[0]) };
  };
  const request = async (input, init) => {
    const url = new URL(input);
    const path = decodeURIComponent(url.pathname);
    calls.push([url.hostname, path, init.method ?? "GET"]);
    if (url.hostname === "api.github.com") {
      if (path.endsWith("/pulls")) return Response.json([]);
      return Response.json(pulls.get(path.split("/").at(-1)));
    }
    if (url.hostname === "console.neon.tech") {
      world.duringNeon?.();
      if (path.endsWith("/branches")) return Response.json({ branches: [...branches.values()], pagination: {} });
      const branch = branches.get(path.split("/").at(-1));
      return branch ? Response.json({ branch }) : Response.json(
        { code: "BRANCH_NOT_FOUND", message: "branch not found" }, { status: 404 }
      );
    }
    if (url.hostname === "cloudresourcemanager.googleapis.com") {
      world.duringScan?.("policy");
      return Response.json(metadata.policy);
    }
    if (url.searchParams.has("fields") && ["artifactregistry.googleapis.com", "run.googleapis.com", "iam.googleapis.com", "secretmanager.googleapis.com"].includes(url.hostname)) {
      const collection = url.searchParams.get("fields").split("(")[0];
      world.duringScan?.(collection);
      return Response.json({ [collection]: metadata[collection] });
    }
    const base = "/storage/v1/b/" + bucket;
    if (path === base) return Response.json({ name: bucket, projectNumber: "759037106024" });
    if (path.startsWith(base + "/o/")) {
      const name = path.slice(base.length + 3);
      if (name.startsWith("preview-")) {
        const record = records.get(name);
        if (!record) return new Response(null, { status: 404 });
        const { generation, body } = record;
        if (!url.searchParams.has("alt")) return Response.json({ name, bucket, generation });
        return Response.json(body, { headers: { "x-goog-generation": generation } });
      }
    }
    return world.request(input, init);
  };
  const observe = ({ desired }, options = {}) => observePreviewClosure({
    desired, request, githubToken: "fake-github", neonAccessToken: "fake-neon",
    sandboxAccessToken: accessToken, neonProjectId: project, workflowId, ...options,
  });
  return { world, records, branches, calls, add, observe, metadata };
};

test("a merge waits for integration cleanup while another closed PR still drains", async () => {
  const { world, branches, calls, add, observe } = fixture();
  const first = add(17, true);
  const second = add(18);
  world.tasks.set(second.queue, { nextPageToken: "more" });
  assert.deepEqual(await Promise.all([observe(first), observe(second)]), [
    { state: "wait", reason: "integration-cleanup", merged: true, database: "present" },
    { state: "wait", reason: "queue-draining", merged: false, database: "present" },
  ]);
  branches.delete(first.branch.id);
  const remaining = await observe(first);
  assert.equal(remaining.reason, "sandbox-resources-remain");
  assert.equal(remaining.residue.queues, "present");
  assert.equal((await observe(second)).reason, "queue-draining");
  branches.delete(second.branch.id);
  assert.deepEqual(await observe(second), { state: "alert", reason: "database-retired-with-work" });
  world.tasks.clear();
  assert.equal((await observe(second)).reason, "sandbox-resources-remain");
  assert.ok(calls.every(([, path, method]) =>
    method === "GET" || (method === "POST" && path.endsWith(":getIamPolicy"))
  ));
});

test("refuses a stale or missing approval, open PR or wrong project before queue and Neon reads", async () => {
  for (const change of [
    ({ pull }) => { pull.state = "open"; },
    ({ row }) => { row.head_sha = sha("b"); },
    ({ row }) => { row.neon_project_id = "other-project"; },
    (_, suite) => suite.records.delete(approvalRecordKey),
  ]) {
    const suite = fixture();
    const pr = suite.add(17);
    change(pr, suite);
    assert.equal((await suite.observe(pr)).state, "unknown");
    assert.equal(suite.world.calls.length, 0);
    assert.ok(!suite.calls.some(([host]) => host === "console.neon.tech"));
  }
});

test("requires explicit build evidence and reports even an older owner", async () => {
  const { add, observe, records } = fixture();
  const pr = add(17);
  pr.build.body.owner = { run_id: "9001", run_attempt: "1", workflow_sha: sha("b"), head_sha: sha("c") };
  assert.equal((await observe(pr)).reason, "build-owned");
  records.delete(buildRecordKey(pr.desired.environment_id));
  assert.equal((await observe(pr)).reason, "build-unverified");
});

for (const [reason, drift] of [
  ["closure-changed", ({ pull }) => { pull.state = "open"; }],
  ["approval-changed", (_, suite) => { suite.records.get(approvalRecordKey).generation = "445"; }],
  ["build-changed", ({ build }) => { build.generation = "124"; }],
  ["queues-changed", ({ queue }, suite) => suite.world.tasks.set(queue, { nextPageToken: "work" })],
  ["queues-unverified", ({ queue }, suite) => suite.world.queues.delete(queue)],
  ["database-unverified", ({ branch }) => { branch.name = "preview/reused"; }],
]) {
  test("rechecks closure evidence around Neon reads – " + reason, async () => {
    const suite = fixture();
    const pr = suite.add(17);
    suite.world.duringNeon = () => drift(pr, suite);
    assert.deepEqual(await suite.observe(pr), { state: "unknown", reason });
  });
}

test("unconfigured closure never reads providers", async () => {
  const { add, calls, observe } = fixture();
  const pr = add(17);
  for (const key of ["desired", "request", "workflowId", "githubToken", "sandboxAccessToken", "neonAccessToken", "neonProjectId"]) {
    assert.equal((await observe(pr, { [key]: undefined })).reason, "configuration-invalid");
  }
  assert.deepEqual(calls, []);
});

test("work seen only before branch absence needs another check", async () => {
  const { world, branches, add, observe } = fixture();
  const pr = add(17);
  world.tasks.set(pr.queue, { nextPageToken: "work" });
  branches.delete(pr.branch.id);
  world.duringNeon = () => world.tasks.clear();
  assert.deepEqual(await observe(pr), { state: "unknown", reason: "queues-changed" });
});

test("work first seen after branch absence raises an alert", async () => {
  const { world, branches, add, observe } = fixture();
  const pr = add(17);
  branches.delete(pr.branch.id);
  world.duringNeon = () => world.tasks.set(pr.queue, { nextPageToken: "work" });
  assert.deepEqual(await observe(pr), { state: "alert", reason: "database-retired-with-work" });
});

test("only scans the project after verified closure, idle builds, quiet queues and Neon absence", async () => {
  const { world, branches, add, observe } = fixture();
  const pr = add(17);
  let reads = 0;
  world.duringScan = () => reads++;
  assert.equal((await observe(pr)).reason, "integration-cleanup");
  branches.clear();
  world.tasks.set(pr.queue, { nextPageToken: "work" });
  assert.equal((await observe(pr)).state, "alert");
  world.tasks.clear();
  pr.build.body.owner = { run_id: "9001", run_attempt: "1", workflow_sha: sha("b"), head_sha: sha("c") };
  assert.equal((await observe(pr)).reason, "build-owned");
  assert.equal(reads, 0);
});

test("distinguishes queues that still exist and limits residual metadata to the closed PR", async () => {
  const { world, branches, metadata, add, observe } = fixture();
  const first = add(17);
  const second = add(170);
  branches.clear();
  world.queues.clear();
  world.objects.clear();
  const secret = "projects/759037106024/secrets/" + second.desired.resources.secret_prefix + "database";
  metadata.secrets.push({ name: secret });
  const [clean, remaining] = await Promise.all([observe(first), observe(second)]);
  assert.equal(clean.state, "observed");
  assert.equal(clean.residue.queues, "absent");
  assert.equal(clean.residue.secrets, "absent");
  assert.equal(remaining.reason, "sandbox-resources-remain");
  assert.equal(remaining.residue.secrets, "present");
  assert.ok(!JSON.stringify(remaining).includes(secret));
  metadata.accounts = null;
  const incomplete = await observe(second);
  assert.equal(incomplete.state, "unknown");
  assert.equal(incomplete.residue.accounts, "unknown");
  assert.equal(incomplete.residue.secrets, "present");
});

for (const [reason, change] of [
  ["closure-changed", ({ pull }) => { pull.state = "open"; }],
  ["approval-changed", (_, suite) => { suite.records.get(approvalRecordKey).generation = "445"; }],
  ["build-changed", ({ build }) => { build.generation = "125"; }],
  ["database-changed", ({ branch }, suite) => suite.branches.set(branch.id, branch)],
  ["queues-changed", ({ queue }, suite) => suite.world.queues.delete(queue)],
  ["database-retired-with-work", ({ queue }, suite) => suite.world.tasks.set(queue, { nextPageToken: "work" })],
]) {
  test("discards the project scan on drift – " + reason, async () => {
    const suite = fixture();
    const pr = suite.add(17);
    suite.branches.clear();
    suite.world.duringScan = () => change(pr, suite);
    const result = await suite.observe(pr);
    assert.equal(result.reason, reason);
    assert.equal(result.state, reason === "database-retired-with-work" ? "alert" : "unknown");
    assert.ok(!Object.hasOwn(result, "residue"));
  });
}

test("a remaining revision blocks a clean scan independently of its service", async () => {
  const { world, branches, metadata, add, observe } = fixture();
  const pr = add(17, true);
  branches.clear();
  world.queues.clear();
  world.objects.clear();
  const { labels, project, region, services } = pr.desired.resources;
  const name = `projects/${project}/locations/${region}/services/${services.api}`;
  metadata.revisions.push({ name: name + "/revisions/" + services.api + "-00001-abc", labels });
  const result = await observe(pr);
  assert.equal(result.reason, "sandbox-resources-remain");
  assert.deepEqual(result.residue, {
    projectGrants: "absent", imageTags: "absent",
    services: "absent", revisions: "present", accounts: "absent", secrets: "absent", queues: "absent",
  });
  metadata.revisions.length = 0;
  assert.equal((await observe(pr)).state, "observed");
});

for (const restored of [false, true]) {
  test("work arrives after confirmed absence and Neon " + (restored ? "returns" : "becomes unreadable"), async () => {
    const { world, branches, add, observe } = fixture();
    const pr = add(17);
    branches.clear();
    world.duringScan = () => {
      world.tasks.set(pr.queue, { nextPageToken: "work" });
      if (restored) branches.set(pr.branch.id, pr.branch);
      else world.duringNeon = () => { throw new Error("unavailable"); };
    };
    assert.deepEqual(await observe(pr), restored
      ? { state: "unknown", reason: "database-changed" }
      : { state: "alert", reason: "database-retired-with-work" });
  });
}

test("Neon becoming unreadable after a quiet scan cannot confirm absence", async () => {
  const { world, branches, add, observe } = fixture();
  const pr = add(17);
  branches.clear();
  world.queues.clear();
  world.objects.clear();
  world.duringScan = () => {
    world.duringNeon = () => { throw new Error("unavailable"); };
  };
  assert.deepEqual(await observe(pr), { state: "unknown", reason: "database-changed" });
});

test("old tags and project grants block only the matching closed preview", async () => {
  const { world, branches, metadata, add, observe } = fixture();
  const first = add(17, true);
  const second = add(170);
  branches.clear();
  world.queues.clear();
  world.objects.clear();
  const { project, region, service_accounts } = first.desired.resources;
  const pkg = `projects/${project}/locations/${region}/repositories/workspace-preview-environments/packages/backend`;
  const tag = second.desired.environment_id + "-" + sha("b");
  metadata.tags.push({ name: pkg + "/tags/" + tag, version: pkg + "/versions/sha256:" + "a".repeat(64) });
  metadata.policy.bindings.push({
    role: "roles/logging.logWriter", members: ["serviceAccount:" + service_accounts.api],
  });
  const [a, b] = await Promise.all([observe(first), observe(second)]);
  for (const result of [a, b]) {
    assert.equal(result.reason, "sandbox-resources-remain");
    assert.equal(result.state, "wait");
    assert.ok(!JSON.stringify(result).includes(tag));
    assert.ok(!JSON.stringify(result).includes(service_accounts.api));
  }
  assert.equal(a.residue.projectGrants, "present");
  assert.equal(a.residue.imageTags, "absent");
  assert.equal(b.residue.projectGrants, "absent");
  assert.equal(b.residue.imageTags, "present");
  metadata.policy.bindings.length = 0;
  assert.equal((await observe(first)).state, "observed");
  assert.equal((await observe(second)).reason, "sandbox-resources-remain");
  metadata.tags.length = 0;
  assert.equal((await observe(second)).state, "observed");
});

for (const [source, field] of [["policy", "projectGrants"], ["tags", "imageTags"]]) {
  test("invalid " + source + " evidence blocks a clean result and preserves other samples", async () => {
    const { world, branches, metadata, add, observe } = fixture();
    const pr = add(17);
    branches.clear();
    world.queues.clear();
    world.objects.clear();
    metadata[source] = null;
    const result = await observe(pr);
    assert.equal(result.state, "unknown");
    assert.equal(result.reason, "sandbox-unverified");
    assert.equal(result.residue[field], "unknown");
    assert.equal(result.residue.queues, "absent");
  });
}

for (const key of ["bindings", "version"]) {
  test("an explicit null policy " + key + " field cannot establish grant removal", async () => {
    const { world, branches, metadata, add, observe } = fixture();
    const pr = add(17);
    branches.clear();
    world.queues.clear();
    world.objects.clear();
    metadata.policy[key] = null;
    const result = await observe(pr);
    assert.equal(result.reason, "sandbox-unverified");
    assert.equal(result.residue.projectGrants, "unknown");
  });
}
