import { previewRegistryRow } from "./registry-state.test-utils.mjs";
import { immutableRepository, registryKey } from "./registry.test-utils.mjs";
import { previewImageRegistry } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewQueueEnqueuerLogicalId, previewQueueEnqueuers, previewQueueLogicalIds, previewQueueTopics } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { coordinatorConnector } from "./coordinator.test-utils.mjs";
import { createQueueGrantController, inspectClosedPreview, inspectPreviewDrain, planQueueGrantRemoval } from "./closure-controller.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalRecordKey, approvalRecordSchema } from "./approval-record.mjs";
import { buildRecordKey, buildRecordSchema } from "./build-record.mjs";
import { observePreviewClosure, verifiedDrainSample } from "./closure-inventory.mjs";
import { previewRecordStateKey, previewStackPrefix, previewStagePrefix, previewStateKey } from "./preview-state.mjs";
import { previewRecordStack } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewQueueStateKey } from "./queue-inventory.mjs";
import { accessToken, bucket, desiredFor, member, queueName, repositoryId, sandbox, sha } from "./queue.test-utils.mjs";
import { ownerId, teamId, projectId } from "./target.mjs";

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
    accounts: [], secrets: [], services: [], revisions: [], repositories: new Map(), registryState: world,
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
    if (url.hostname === "api.vercel.com") {
      world.duringScan?.("deployments");
      const reply = world.vercel?.(url, init);
      if (reply) return reply;
      if (path === "/v2/oauth/access_token") {
        return Response.json({ token_type: "Bearer", access_token: "stub-vercel" });
      }
      if (path === "/v9/projects/" + projectId) {
        return Response.json({ id: projectId, accountId: teamId, ssoProtection: { deploymentType: "preview" } });
      }
      if (path === "/v7/deployments") {
        return Response.json({ deployments: [], pagination: { count: 0, next: null, prev: null } });
      }
      if (path.startsWith("/v13/deployments/")) {
        return Response.json({ error: { code: "not_found", message: "Deployment not found" } }, { status: 404 });
      }
      throw new Error("unexpected Vercel read");
    }
    if (url.hostname === "api.github.com") {
      if (path.endsWith("/pulls")) {
        const head = url.searchParams.get("head");
        return Response.json([...pulls.values()].filter(
          (pull) => pull.state === "open" && head === "Deskohub:" + pull.head.ref
        ));
      }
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
    if (url.hostname === "artifactregistry.googleapis.com") {
      assert.equal(init.method, "GET");
      const [name, suffix] = path.slice(4).split(/(?=\/dockerImages|\/packages\/backend\/tags)/);
      const repository = metadata.repositories.get(name);
      world.duringScan?.("repository");
      if (!repository) return Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
      if (suffix === "/dockerImages") return Response.json({ dockerImages: repository.images });
      if (suffix === "/packages/backend/tags") return Response.json({ tags: repository.tags });
      assert.equal(suffix, undefined);
      return Response.json(repository.policy);
    }
    if (url.searchParams.has("fields") && ["run.googleapis.com", "iam.googleapis.com", "secretmanager.googleapis.com"].includes(url.hostname)) {
      const collection = url.searchParams.get("fields").split("(")[0];
      if (url.searchParams.get("fields").includes("containers(image)")) {
        world.duringImageScan?.(collection);
        return Response.json({ [collection]: metadata.images?.[collection] ?? [] });
      }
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
    vercelCredentials: {
      VERCEL_CLIENT_ID: "stub-id", VERCEL_CLIENT_SECRET: "stub-secret", VERCEL_INSTALLATION_ID: "stub-installation",
    },
    sandboxAccessToken: accessToken, neonProjectId: project, workflowId, ...options,
  });
  return { world, records, branches, calls, add, observe, metadata, request };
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
    method === "GET" || (method === "POST" && (path.endsWith(":getIamPolicy") || path === "/v2/oauth/access_token"))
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
    alchemyStage: "absent", alchemyRecordStage: "absent", projectGrants: "absent", imageRepository: "absent", imageTags: "absent", cloudRunImageReferences: "absent", deployments: "absent",
    queueGrants: "absent", services: "absent", revisions: "present", accounts: "absent", secrets: "absent", queues: "absent",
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

const addRegistry = (metadata, desired, shaChar = "a") => {
  const { name, image, packageName } = previewImageRegistry(desired.environment_id);
  const tag = desired.environment_id + "-" + sha(shaChar);
  const digest = "sha256:" + "d".repeat(64);
  const item = { name: packageName + "/tags/" + tag, version: packageName + "/versions/" + digest };
  const registry = {
    policy: immutableRepository(desired),
    tags: [item],
    images: [{ name: name + "/dockerImages/backend@" + digest, uri: image + "@" + digest, tags: [tag] }],
  };
  metadata.repositories.set(name, registry);
  metadata.registryState.putObject(registryKey(desired), previewRegistryRow(desired, registry.policy.createTime));
  return { registry, packageName, item, digest, tag };
};

test("old tags and project grants block only the matching closed preview", async () => {
  const { world, branches, metadata, add, observe } = fixture();
  const first = add(17, true);
  const second = add(170);
  branches.clear();
  world.queues.clear();
  world.objects.clear();
  const { service_accounts } = first.desired.resources;
  const { registry, tag } = addRegistry(metadata, second.desired, "b");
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
  assert.equal(b.residue.imageRepository, "present");
  assert.equal(b.residue.cloudRunImageReferences, "absent");
  assert.equal(a.residue.cloudRunImageReferences, "absent");
  metadata.policy.bindings.length = 0;
  assert.equal((await observe(first)).state, "observed");
  assert.equal((await observe(second)).reason, "sandbox-resources-remain");
  registry.tags.length = 0;
  registry.images.length = 0;
  const empty = await observe(second);
  assert.equal(empty.reason, "sandbox-resources-remain");
  assert.equal(empty.residue.imageRepository, "present");
  assert.equal(empty.residue.imageTags, "absent");
  metadata.repositories.clear();
  assert.equal((await observe(second)).reason, "sandbox-unverified");
  world.objects.delete(registryKey(second.desired));
  assert.equal((await observe(second)).state, "observed");
});

for (const [source, field] of [["policy", "projectGrants"], ["tags", "imageTags"]]) {
  test("invalid " + source + " evidence blocks a clean result and preserves other samples", async () => {
    const { world, branches, metadata, add, observe } = fixture();
    const pr = add(17);
    branches.clear();
    world.queues.clear();
    world.objects.clear();
    if (source === "tags") addRegistry(metadata, pr.desired).registry.tags = null;
    else metadata[source] = null;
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

const closedSite = () => {
  const suite = fixture();
  const pr = suite.add(17, true);
  suite.branches.clear();
  suite.world.queues.clear();
  suite.world.objects.clear();
  const site = {
    id: pr.row.vercel_deployment_id, projectId, ownerId: teamId, target: null,
    gitSource: { type: "github", repoId: repositoryId, ref: pr.row.head_ref, sha: pr.row.head_sha, prId: 17 },
  };
  return { ...suite, pr, site };
};

const taggedSite = () => {
  const suite = closedSite();
  return { ...suite, ...addRegistry(suite.metadata, suite.pr.desired) };
};

test("a sibling revision blocks only when it names the closed PR's repository", async () => {
  const { pr, metadata, digest, tag, observe } = taggedSite();
  const { services, project, region, image_repository } = desiredFor(170).resources;
  const name = `projects/${project}/locations/${region}/services/${services.api}/revisions/${services.api}-old`;
  for (const [image, expected] of [
    [image_repository + "@" + digest, "absent"],
    [pr.desired.resources.image_repository + "@" + digest, "present"],
    [pr.desired.resources.image_repository + ":" + tag, "present"],
    [pr.desired.resources.image_repository + "@sha256:" + "b".repeat(64), "unknown"],
  ]) {
    metadata.images = { revisions: [{ name, containers: [{ image }] }] };
    const result = await observe(pr);
    assert.equal(result.reason, expected === "unknown" ? "sandbox-unverified" : "sandbox-resources-remain");
    assert.equal(result.residue.cloudRunImageReferences, expected);
    for (const value of [name, digest, tag, image_repository, pr.desired.environment_id]) {
      assert.ok(!JSON.stringify(result).includes(value));
    }
  }
});

test("unknown ownership, untagged images and foreign packages never look clean", async () => {
  for (const alter of [
    ({ policy }) => { policy.labels = desiredFor(170).resources.labels; },
    ({ policy }) => { policy.dockerConfig.immutableTags = false; },
    ({ images }) => { images[0].tags = []; },
    ({ images }) => { images[0].name = images[0].name.replace("/backend@", "/other@"); },
    ({ tags }) => { tags.push({ ...tags[0], name: tags[0].name + "-other" }); },
  ]) {
    const { pr, registry, observe } = taggedSite();
    alter(registry);
    assert.equal((await observe(pr)).reason, "sandbox-unverified");
  }
});

test("incomplete Cloud Run image evidence blocks closure but preserves stable tag evidence", async () => {
  const { pr, metadata, observe } = taggedSite();
  metadata.images = { services: [{ name: "unusable" }] };
  const result = await observe(pr);
  assert.equal(result.reason, "sandbox-unverified");
  assert.equal(result.residue.imageTags, "present");
  assert.equal(result.residue.cloudRunImageReferences, "unknown");
});

for (const drift of ["removed", "digest", "shared", "unreadable", "replaced", "rewritten", "gone"]) {
  test("discard image references on registry drift during the regional scan — " + drift, async () => {
    const { pr, world, metadata, item, registry, packageName, observe } = taggedSite();
    world.duringImageScan = () => {
      delete world.duringImageScan;
      if (drift === "removed") registry.tags.length = 0;
      if (drift === "digest") item.version = packageName + "/versions/sha256:" + "e".repeat(64);
      if (drift === "shared") registry.tags.push({ ...item, name: packageName + "/tags/another-owner" });
      if (drift === "unreadable") registry.tags = null;
      if (drift === "replaced") registry.policy.createTime = "2026-12-01T10:00:01Z";
      if (drift === "rewritten") {
        const key = registryKey(pr.desired);
        world.putObject(key, world.objects.get(key).body);
      }
      if (drift === "gone") metadata.repositories.clear();
    };
    const result = await observe(pr);
    assert.equal(result.reason, "sandbox-unverified");
    assert.equal(result.residue.imageTags, "unknown");
    assert.ok(!Object.hasOwn(result.residue, "cloudRunImageReferences"));
  });
}

test("incomplete image references cannot suppress tasks arriving after database retirement", async () => {
  const { pr, metadata, world, observe } = taggedSite();
  world.deploy(pr.desired);
  world.duringImageScan = () => {
    metadata.images = { services: [{ name: "unusable" }] };
    world.tasks.set(pr.queue, { tasks: [{}] });
  };
  assert.deepEqual(await observe(pr), { state: "alert", reason: "database-retired-with-work" });
});

test("an absent or empty repository still needs a regional reference scan", async () => {
  const { pr, metadata, observe, registry, digest } = taggedSite();
  registry.tags = [];
  registry.images = [];
  const { project, region, services, image_repository } = pr.desired.resources;
  const name = `projects/${project}/locations/${region}/services/${services.api}`;
  metadata.images = { services: [{ name, template: { containers: [{ image: image_repository + "@" + digest }] } }] };
  assert.equal((await observe(pr)).reason, "sandbox-unverified");
  metadata.repositories.clear();
  metadata.registryState.objects.delete(registryKey(pr.desired));
  assert.equal((await observe(pr)).reason, "sandbox-unverified");
  metadata.images.services.length = 0;
  assert.equal((await observe(pr)).state, "observed");
});

test("a repository created during an empty scan invalidates the result", async () => {
  const { pr, world, metadata, observe } = closedSite();
  world.duringImageScan = () => addRegistry(metadata, pr.desired);
  const result = await observe(pr);
  assert.equal(result.reason, "sandbox-unverified");
  assert.equal(result.residue.imageRepository, "unknown");
});

test("closed preview needs installation credentials but missing credentials never suppress a drain alert", async () => {
  const { calls, observe, pr, world } = closedSite();
  const options = { vercelCredentials: { VERCEL_TOKEN: "static" } };
  assert.equal((await observe(pr, options)).reason, "deployments-unverified");
  assert.ok(!calls.some(([host]) => host === "api.vercel.com"));
  world.deploy(pr.desired);
  world.tasks.set(pr.queue, { nextPageToken: "work" });
  assert.equal((await observe(pr, options)).state, "alert");
});

test("only the approved deployment is checked, with the minted token, between project checks", async () => {
  const { world, observe, pr, site } = closedSite();
  const reads = [];
  world.vercel = (url, init) => {
    reads.push([url, init]);
  };
  assert.equal((await observe(pr)).state, "observed");
  assert.equal(reads.length, 5);
  assert.equal(reads[0][0].pathname, "/v2/oauth/access_token");
  assert.equal(reads[0][1].method, "POST");
  assert.equal(reads[1][0].pathname, "/v9/projects/" + projectId);
  assert.equal(reads.at(-1)[0].pathname, "/v9/projects/" + projectId);
  assert.ok(reads.some(([url]) => url.pathname === "/v13/deployments/" + site.id));
  for (const [url, init] of reads.slice(1)) {
    assert.equal(url.searchParams.get("teamId"), teamId);
    assert.equal(init.redirect, "error");
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer stub-vercel");
  }
});

test("access loss and ambiguous deployment replies never prove absence", async () => {
  const { world, observe, pr, site } = closedSite();
  for (const reply of [
    () => new Response(null, { status: 404 }),
    () => Response.json({ error: { code: "not_found", message: "Project not found" } }, { status: 404 }),
    () => Response.json({ error: { code: "forbidden", message: "Deployment not found" } }, { status: 404 }),
    () => new Response(null, { status: 403 }),
    // The approved deployment still exists despite an empty branch listing.
    () => Response.json(site),
    () => Response.json({ ...site, projectId: "foreign" }),
    () => new Response("x".repeat(2 * 1024 * 1024 + 1)),
    () => { throw new Error("stub-vercel"); },
  ]) {
    world.vercel = (url) => url.pathname.startsWith("/v13/") ? reply() : undefined;
    const result = await observe(pr);
    assert.equal(result.reason, "deployments-unverified");
    assert.equal(result.residue.deployments, "unknown");
    assert.ok(!JSON.stringify(result).includes("stub-vercel"));
  }
  for (const changedRead of [1, 2]) {
    let count = 0;
    world.vercel = (url) => {
      if (url.pathname.startsWith("/v9/") && ++count === changedRead) {
        return Response.json({ id: projectId, accountId: teamId, ssoProtection: null });
      }
    };
    assert.equal((await observe(pr)).reason, "deployments-unverified");
    assert.equal(count, changedRead);
  }
});

test("historical and current Vercel deployments block only their own closed PR", async () => {
  const { world, branches, observe, pr, site, add } = closedSite();
  const other = add(18);
  branches.clear();
  world.queues.clear();
  world.objects.clear();
  const remaining = {
    uid: "dpl_older", projectId, target: null, state: "CANCELED",
    meta: { githubCommitRef: pr.row.head_ref, githubRepoId: String(repositoryId), githubCommitSha: sha("b") },
  };
  let direct;
  world.vercel = (url) => {
    if (url.pathname === "/v7/deployments" && url.searchParams.get("branch") === pr.row.head_ref) {
      return Response.json({ deployments: [remaining], pagination: { count: 1, next: null, prev: null } });
    }
    if (url.pathname === "/v13/deployments/" + site.id && direct) return Response.json(direct);
  };
  const [old, clean] = await Promise.all([observe(pr), observe(other)]);
  assert.equal(old.reason, "deployments-remain");
  assert.equal(old.residue.deployments, "present");
  assert.equal(clean.state, "observed");
  assert.equal(clean.residue.deployments, "absent");
  assert.ok(!JSON.stringify(old).includes(remaining.uid));
  direct = { ...site, gitSource: { ...site.gitSource, prId: undefined } };
  remaining.uid = site.id;
  remaining.meta.githubCommitSha = pr.row.head_sha;
  assert.equal((await observe(pr)).reason, "deployments-remain");
  direct = site;
  assert.equal((await observe(pr)).reason, "deployments-remain");
  for (const change of [
    { ownerId: "another" }, { projectId: "another" }, { id: "dpl_other" }, { target: "production" },
    { gitSource: { ...site.gitSource, prId: 18 } }, { gitSource: { ...site.gitSource, ref: other.row.head_ref } },
    { gitSource: { ...site.gitSource, sha: sha("b") } }, { gitSource: { ...site.gitSource, repoId: 2 } },
  ]) {
    direct = { ...site, ...change };
    assert.equal((await observe(pr)).reason, "deployments-unverified");
  }
});

const controller = (suite, pr) => {
  const run = {
    id: Number(pr.row.pr_number) + 100, run_attempt: 1, workflow_id: Number(workflowId),
    path: ".github/workflows/workspace-preview-request.yml", event: "workflow_dispatch",
    head_branch: "main", head_sha: sha("c"), repository: repo, head_repository: repo,
    status: "in_progress", conclusion: null,
  };
  const env = {
    GITHUB_EVENT_NAME: run.event, GITHUB_REPOSITORY: repo.full_name,
    GITHUB_REPOSITORY_ID: String(repositoryId), GITHUB_REPOSITORY_OWNER_ID: String(ownerId),
    GITHUB_REF: "refs/heads/main", GITHUB_REF_PROTECTED: "true",
    GITHUB_WORKFLOW_REF: repo.full_name + "/" + run.path + "@refs/heads/main",
    GITHUB_WORKFLOW_SHA: run.head_sha, GITHUB_SHA: run.head_sha,
    GITHUB_RUN_ID: String(run.id), GITHUB_RUN_ATTEMPT: "1",
    WORKSPACE_PREVIEW_MODE: "on-demand", PR_NUMBER: pr.row.pr_number, HEAD_SHA: pr.row.head_sha,
  };
  const lease = {
    pool_name: "dotypos-sandbox", shard_count: 4, allocated_shard: 1, acquired: true,
    preview_branch: pr.row.head_ref, repository: repo.full_name, run_id: String(run.id), run_attempt: "1",
  };
  const events = [];
  const query = async (_, [pool, branch]) => {
    events.push("lease");
    return { rows: pool === lease.pool_name && branch === lease.preview_branch ? [lease] : [] };
  };
  const request = async (input, init) => {
    const url = new URL(input);
    const path = decodeURIComponent(url.pathname);
    if (path.includes("/actions/runs/")) {
      events.push("run");
      assert.ok(["", "/attempts/1"].some((suffix) => path === "/repos/" + repo.full_name + "/actions/runs/" + run.id + suffix));
      return Response.json(run);
    }
    events.push(path);
    if (url.hostname === "storage.googleapis.com") {
      const expected = path.includes(approvalRecordKey) || path.endsWith(bucket) ? null : accessToken;
      const auth = new Headers(init.headers).get("authorization");
      if (path.includes(approvalRecordKey)) assert.equal(auth, "Bearer stub-approval");
      if (expected) assert.equal(auth, "Bearer " + expected);
    }
    return suite.request(input, init);
  };
  const dispatch = (inspect, extra) => inspect({
    env, query: assert.fail, connectCoordinator: coordinatorConnector(query), request, workflowId, neonProjectId: project, sandboxAccessToken: accessToken,
    approvalAccessToken: "stub-approval",
    credentials: {
      GH_TOKEN: "fake-github", NEON_API_KEY: "fake-neon",
      VERCEL_CLIENT_ID: "stub-id", VERCEL_CLIENT_SECRET: "stub-secret", VERCEL_INSTALLATION_ID: "stub-installation",
    },
    ...extra,
  });
  return {
    env, run, lease, events, query,
    inspect: (extra) => dispatch(inspectClosedPreview, extra),
    drain: (extra) => dispatch(inspectPreviewDrain, extra),
    grants: (extra) => dispatch(createQueueGrantController, extra),
    plan: (extra) => dispatch(planQueueGrantRemoval, extra),
  };
};

test("leftover Alchemy state blocks only its own closed PR until a fresh empty scan", async () => {
  const suite = fixture();
  const first = suite.add(12, true);
  const second = suite.add(123);
  const { world, branches } = suite;
  branches.clear();
  world.queues.clear();
  world.objects.clear();
  const prefix = previewStagePrefix(second.desired.environment_id);
  const key = prefix + "nested/private-row.json";
  world.putObject(key, { private: "never-return" });
  world.putObject(prefix + "another.json", {});
  const a = controller(suite, first);
  const b = controller(suite, second);
  const [clean, remaining] = await Promise.all([a.inspect(), b.inspect()]);
  assert.equal(clean.state, "observed");
  assert.equal(clean.residue.alchemyStage, "absent");
  assert.equal(remaining.state, "wait");
  assert.equal(remaining.reason, "sandbox-resources-remain");
  assert.equal(remaining.residue.alchemyStage, "present");
  assert.doesNotMatch(JSON.stringify(remaining), /private-row|never-return|another.json/);
  assert.ok(world.calls.every(({ url }) => !decodeURIComponent(url).includes(key)));
  world.objects.clear();
  assert.equal((await b.inspect()).state, "observed");
});

test("a stage appearing or disappearing during the resource scan needs a fresh inspection", async () => {
  for (const initiallyPresent of [true, false]) {
    const { pr, observe, world } = closedSite();
    const key = previewStagePrefix(pr.desired.environment_id) + "other.json";
    if (initiallyPresent) world.putObject(key, {});
    world.duringScan = () => {
      if (initiallyPresent) world.objects.delete(key);
      else world.putObject(key, {});
    };
    const result = await observe(pr);
    assert.equal(result.reason, "sandbox-unverified");
    assert.equal(result.residue.alchemyStage, "unknown");
    assert.equal(result.residue.queues, "absent");
  }
});

test("either unreadable stage listing blocks closure without hiding stranded work", async () => {
  for (const failedRead of [1, 2, 3, 4]) {
    const { pr, observe, world, request } = closedSite();
    let listings = 0;
    const options = { request: (input, init) => {
      const url = new URL(input);
      if (url.hostname === "storage.googleapis.com" &&
          url.searchParams.get("fields") === "items(name),nextPageToken" &&
          ++listings === failedRead) return new Response("private", { status: 403 });
      return request(input, init);
    } };
    const result = await observe(pr, options);
    assert.equal(listings, 4);
    assert.equal(result.reason, "sandbox-unverified");
    const failedStack = failedRead % 2 ? "alchemyStage" : "alchemyRecordStage";
    assert.equal(result.residue[failedStack], "unknown");
    assert.ok(!JSON.stringify(result).includes("private"));
    listings = 0;
    world.deploy(pr.desired);
    world.duringScan = () => world.tasks.set(pr.queue, { nextPageToken: "work" });
    assert.deepEqual(await observe(pr, options), { state: "alert", reason: "database-retired-with-work" });
    assert.equal(listings, 4);
  }
});

test("a record-stack object alone keeps its own closed PR waiting", async () => {
  const suite = fixture();
  const first = suite.add(12, true);
  const second = suite.add(123);
  const { world, branches } = suite;
  branches.clear();
  world.queues.clear();
  world.objects.clear();
  const own = previewStackPrefix(previewRecordStack, second.desired.environment_id);
  for (const key of [
    previewRecordStateKey(second.desired.environment_id, "deployment-record"),
    previewRecordStateKey(second.desired.environment_id, "__lease__"),
    own + "nested/private-row.json",
  ]) {
    world.objects.clear();
    world.putObject(key, { private: "never-return" });
    const [clean, remaining] = await Promise.all([suite.observe(first), suite.observe(second)]);
    assert.equal(clean.state, "observed", key);
    assert.equal(clean.residue.alchemyRecordStage, "absent");
    assert.equal(remaining.state, "wait", key);
    assert.equal(remaining.reason, "sandbox-resources-remain");
    assert.equal(remaining.residue.alchemyStage, "absent");
    assert.equal(remaining.residue.alchemyRecordStage, "present");
    assert.doesNotMatch(JSON.stringify(remaining), /private-row|never-return|deployment-record/);
  }
  world.objects.clear();
  assert.equal((await suite.observe(second)).state, "observed");
});

test("a record stage changing during the scan or a forged record listing needs a fresh inspection", async () => {
  for (const initiallyPresent of [true, false]) {
    const { pr, observe, world } = closedSite();
    const key = previewRecordStateKey(pr.desired.environment_id, "deployment-record");
    if (initiallyPresent) world.putObject(key, {});
    world.duringScan = () => {
      if (initiallyPresent) world.objects.delete(key);
      else world.putObject(key, {});
    };
    const result = await observe(pr);
    assert.equal(result.reason, "sandbox-unverified");
    assert.equal(result.residue.alchemyRecordStage, "unknown");
    assert.equal(result.residue.alchemyStage, "absent");
  }
  for (const body of [
    { items: [{ name: "DeskohubWorkspacePreviewEnvironment/stub/api.json" }] },
    { items: [], nextPageToken: "stub-page-token" },
    { kind: "storage#objects" },
  ]) {
    const { pr, observe, request } = closedSite();
    const options = { request: (input, init) => {
      const url = new URL(input);
      if (url.hostname === "storage.googleapis.com" &&
          url.searchParams.get("prefix")?.startsWith(previewRecordStack + "/")) return Response.json(body);
      return request(input, init);
    } };
    const result = await observe(pr, options);
    assert.equal(result.reason, "sandbox-unverified", JSON.stringify(body));
    assert.equal(result.residue.alchemyRecordStage, "unknown");
  }
});

test("protected closure resolves each branch from its approval and rechecks the acquired lease", async () => {
  const suite = closedSite();
  const other = suite.add(18);
  const a = controller(suite, suite.pr);
  const b = controller(suite, other);
  const [clean, waiting] = await Promise.all([
    a.inspect({ desired: other.desired, readLease: () => undefined, readApprovals: () => [] }), b.inspect(),
  ]);
  assert.equal(clean.state, "observed");
  assert.equal(clean.merged, true);
  assert.equal(waiting.reason, "integration-cleanup");
  for (const { events } of [a, b]) {
    const proof = ["run", "run", "lease", "run", "run"];
    assert.deepEqual(events.slice(3, 8), proof);
    assert.deepEqual(events.slice(-5), proof);
  }
  assert.equal((await a.inspect({ connectCoordinator: coordinatorConnector(b.query) })).reason, "controller-unverified");
});

test("closure rejects an untrusted dispatch before reading the approval bucket", async () => {
  const suite = closedSite();
  const { env, events, inspect } = controller(suite, suite.pr);
  for (const override of [
    { GITHUB_REF_PROTECTED: "false" }, { WORKSPACE_PREVIEW_MODE: undefined }, { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_SHA: sha("d") }, { GITHUB_REPOSITORY: "other/repo" }, { HEAD_SHA: "bad" }, { PR_NUMBER: 17 },
  ]) assert.equal((await inspect({ env: { ...env, ...override } })).state, "unknown");
  for (const key of ["request", "connectCoordinator", "workflowId", "approvalAccessToken", "sandboxAccessToken", "credentials"]) {
    assert.equal((await inspect({ [key]: undefined })).state, "unknown");
  }
  assert.deepEqual(events, []);
});

test("no closure scan on a stale target, lost lease, finished run or replaced approval", async () => {
  const suite = closedSite();
  const { inspect, env, run, lease, query } = controller(suite, suite.pr);
  assert.equal((await inspect({ env: { ...env, HEAD_SHA: sha("b") } })).reason, "approval-unverified");
  assert.equal((await inspect({ query, connectCoordinator: coordinatorConnector(query, { primary: false }) })).reason, "controller-unverified");
  lease.acquired = false;
  assert.equal((await inspect({ readLease: () => lease })).reason, "controller-unverified");
  lease.acquired = true;
  run.status = "completed";
  run.conclusion = "success";
  assert.equal((await inspect()).reason, "controller-unverified");
  run.status = "in_progress";
  run.conclusion = null;
  const changed = await inspect({ connectCoordinator: coordinatorConnector((...args) => {
    suite.records.get(approvalRecordKey).generation = "999";
    return query(...args);
  }) });
  assert.equal(changed.reason, "approval-changed");
  assert.ok(suite.calls.every(([host]) => ["storage.googleapis.com", "api.github.com"].includes(host)));
});

test("a lost lease or rerun discards the inventory without suppressing a drain alert", async () => {
  for (const drift of ["lease", "rerun", "alert"]) {
    const suite = closedSite();
    const { inspect, lease, run } = controller(suite, suite.pr);
    if (drift === "alert") suite.world.deploy(suite.pr.desired);
    suite.world.duringScan = () => {
      if (drift === "rerun") run.run_attempt = 2;
      else lease.run_id = "987";
      if (drift === "alert") suite.world.tasks.set(suite.pr.queue, { nextPageToken: "pending" });
    };
    assert.deepEqual(await inspect(), drift === "alert"
      ? { state: "alert", reason: "database-retired-with-work" }
      : { state: "unknown", reason: "controller-changed" });
  }
});

const removeEnqueuers = (world, pr, topics = previewQueueTopics) => {
  for (const topic of topics) world.queuePolicies.set(queueName(pr.desired, topic), { etag: "BwU=", bindings: [] });
};

const openPreview = (suite, number) => {
  const pr = suite.add(number);
  Object.assign(pr.pull, { state: "open", closed_at: null });
  return { ...pr, ...controller(suite, pr) };
};

test("inspect open previews independently before the integration can retire a branch", async () => {
  const suite = fixture();
  const a = openPreview(suite, 17);
  const b = openPreview(suite, 18);
  suite.world.tasks.set(a.queue, { tasks: [{}] });
  removeEnqueuers(suite.world, a);
  removeEnqueuers(suite.world, b);
  const quiet = { state: "observed", database: "present", queues: "no-pending-tasks", queueGrants: "absent" };
  assert.deepEqual(await Promise.all([a.drain({ desired: b.desired }), b.drain()]), [
    { state: "wait", reason: "queue-draining", database: "present" }, quiet,
  ]);
  for (const { events } of [a, b]) assert.equal(events.filter(x => x === "lease").length, 2);
  suite.world.tasks.clear();
  assert.deepEqual(await a.drain(), quiet);
  a.build.body.owner = { run_id: "9001", run_attempt: "1", workflow_sha: sha("b"), head_sha: sha("c") };
  assert.equal((await a.drain()).reason, "build-owned");
  assert.deepEqual(await b.drain(), quiet);
  assert.ok(suite.calls.every(([, path, method]) => method === "GET" ||
    (method === "POST" && path.endsWith(":getIamPolicy"))));
});

test("open and closed dispatches cannot substitute for each other", async () => {
  const suite = fixture();
  const a = openPreview(suite, 17);
  const b = controller(suite, suite.add(18, true));
  assert.equal((await a.inspect({ beforeClose: true })).reason, "closure-unverified");
  assert.equal((await b.drain({ beforeClose: false })).reason, "open-pr-unverified");
  assert.equal((await a.drain({ connectCoordinator: coordinatorConnector(b.query) })).reason, "controller-unverified");
  assert.equal(suite.world.calls.length, 0);
});

test("an open preview without its approved database cannot pass or start a cleanup scan", async () => {
  const suite = fixture();
  const pr = openPreview(suite, 17);
  suite.branches.clear();
  let scanned = false;
  suite.world.duringScan = () => { scanned = true; };
  assert.deepEqual(await pr.drain(), { state: "unknown", reason: "database-missing" });
  suite.world.tasks.set(pr.queue, { tasks: [{}] });
  suite.world.duringNeon = () => { pr.lease.acquired = false; };
  assert.deepEqual(await pr.drain(), { state: "alert", reason: "database-retired-with-work" });
  assert.equal(scanned, false);
});

for (const [reason, change] of [
  ["open-pr-changed", ({ pull }) => { pull.state = "closed"; }],
  ["open-pr-changed", ({ pull }) => { pull.head.sha = sha("f"); }],
  ["build-changed", ({ build }) => { build.generation = "125"; }],
  ["approval-changed", (_, suite) => { suite.records.get(approvalRecordKey).generation = "999"; }],
  ["queues-changed", ({ queue }, suite) => suite.world.tasks.set(queue, { tasks: [{}] })],
  ["queues-unverified", ({ queue }, suite) => suite.world.queues.delete(queue)],
  ["database-unverified", ({ branch }) => { branch.name = "preview/reused"; }],
  ["controller-changed", ({ lease }) => { lease.acquired = false; }],
]) {
  test("discard open drain evidence on drift – " + reason, async () => {
    const suite = fixture();
    const pr = openPreview(suite, 17);
    suite.world.duringNeon = () => change(pr, suite);
    assert.deepEqual(await pr.drain(), { state: "unknown", reason });
  });
}

for (const phase of ["drain", "plan", "closed", "scan"]) {
  for (const drift of ["approval", "PR state"]) {
    test(phase + " preserves a stranded task alert across " + drift + " changes", async () => {
      const suite = fixture();
      const open = phase === "drain" || phase === "plan";
      const pr = open ? openPreview(suite, 17) : suite.add(17);
      const inspect = open ? pr[phase] : controller(suite, pr).inspect;
      suite.branches.delete(pr.branch.id);
      if (phase === "plan") removeEnqueuers(suite.world, pr);
      const interrupt = () => {
        suite.world.tasks.set(pr.queue, { tasks: [{}] });
        if (drift === "approval") suite.records.get(approvalRecordKey).generation = "445";
        else pr.pull.state = open ? "closed" : "open";
      };
      if (phase === "scan") suite.world.duringScan = interrupt;
      else suite.world.duringNeon = interrupt;
      assert.deepEqual(await inspect(), { state: "alert", reason: "database-retired-with-work" });
    });
  }
}

test("a merge during the open check cannot hide stranded tasks", async () => {
  const suite = fixture();
  const pr = openPreview(suite, 17);
  suite.world.duringNeon = () => {
    const now = "2026-12-01T10:00:00Z";
    Object.assign(pr.pull, { state: "closed", merged: true, merged_at: now, closed_at: now });
    suite.branches.clear();
    suite.world.tasks.set(pr.queue, { tasks: [{}] });
  };
  assert.deepEqual(await pr.drain(), { state: "alert", reason: "database-retired-with-work" });
});

test("an empty queue with a direct enqueuer still blocks only its own preview", async () => {
  const suite = fixture();
  const a = openPreview(suite, 17);
  const b = openPreview(suite, 18);
  const grant = suite.world.queuePolicies.get(a.queue);
  removeEnqueuers(suite.world, a, previewQueueTopics.slice(1));
  removeEnqueuers(suite.world, b);
  const [waiting, quiet] = await Promise.all([a.drain(), b.drain()]);
  assert.deepEqual(waiting, { state: "wait", database: "present", reason: "enqueue-grants-remain" });
  assert.equal(quiet.state, "observed");
  suite.world.duringNeon = () => removeEnqueuers(suite.world, a);
  assert.equal((await a.drain()).reason, "queues-changed");
  assert.equal((await a.drain()).state, "observed");
  suite.world.duringNeon = () => suite.world.queuePolicies.set(a.queue, grant);
  assert.equal((await a.drain()).reason, "queues-changed");
});

test("closed inspection distinguishes remaining queues from direct grants and still alerts after removal", async () => {
  const suite = fixture();
  const pr = suite.add(17, true);
  suite.branches.clear();
  const grant = suite.world.queuePolicies.get(pr.queue);
  assert.equal((await suite.observe(pr)).residue.queueGrants, "present");
  removeEnqueuers(suite.world, pr);
  const result = await suite.observe(pr);
  assert.equal(result.reason, "sandbox-resources-remain");
  assert.equal(result.residue.queues, "present");
  assert.equal(result.residue.queueGrants, "absent");
  suite.world.tasks.set(pr.queue, { tasks: [{}] });
  assert.deepEqual(await suite.observe(pr), { state: "alert", reason: "database-retired-with-work" });
  suite.world.tasks.clear();
  suite.world.duringScan = () => suite.world.queuePolicies.set(pr.queue, grant);
  assert.equal((await suite.observe(pr)).reason, "queues-changed");
});

test("an open preview without queues needs agreement from state and Cloud Tasks", async () => {
  const suite = fixture();
  const pr = openPreview(suite, 17);
  suite.world.objects.clear();
  assert.equal((await pr.drain()).reason, "queues-unverified");
  suite.world.queues.clear();
  assert.deepEqual(await pr.drain(), {
    state: "observed", database: "present", queues: "no-pending-tasks", queueGrants: "absent",
  });
});

const recordGrants = (world, { desired }, topics = previewQueueTopics) => {
  const keys = {};
  for (const topic of topics) {
    keys[topic] = {};
    for (const role of previewQueueEnqueuers[topic]) {
      const logicalId = previewQueueEnqueuerLogicalId(previewQueueLogicalIds[topic], role);
      const key = previewStateKey(desired.environment_id, logicalId);
      const props = {
        kind: "cloudtasks.queue", name: queueName(desired, topic),
        role: "roles/cloudtasks.enqueuer", member: member(desired, role),
      };
      world.putObject(key, {
        kind: "resource", resourceType: "GCP.IAM.Member", logicalId, fqn: logicalId,
        status: "created", bindings: [], props, attr: { ...props },
      });
      keys[topic][role] = key;
    }
  }
  return keys;
};

test("drain and closed inspections never request grant rows", async () => {
  const suite = fixture();
  const open = openPreview(suite, 17);
  const closed = suite.add(170, true);
  suite.branches.delete(closed.branch.id);
  recordGrants(suite.world, open);
  recordGrants(suite.world, closed);
  assert.equal((await open.drain()).reason, "enqueue-grants-remain");
  assert.equal((await controller(suite, closed).inspect()).reason, "sandbox-resources-remain");
  assert.equal(suite.world.calls.some(({ url }) => decodeURIComponent(url).includes("Enqueuer")), false);
});

test("a rewritten grant invalidates only its own plan even when the policy stays identical", async () => {
  const suite = fixture();
  const a = openPreview(suite, 17);
  const b = openPreview(suite, 170);
  const [topic] = previewQueueTopics;
  const key = recordGrants(suite.world, a)[topic].worker;
  const other = recordGrants(suite.world, b)[topic];
  suite.world.duringNeon = () => suite.world.putObject(key, suite.world.objects.get(key).body);
  const [first, second] = await Promise.all([a.plan(), b.plan()]);
  assert.deepEqual(first, { state: "unknown", reason: "grant-state-changed" });
  assert.equal(second.state, "planned");
  assert.deepEqual(second.remove[0].grant_generations, {
    api: suite.world.objects.get(other.api).generation,
    worker: suite.world.objects.get(other.worker).generation,
  });
});

test("grant plans refuse both unrecorded live grants and stale rows after removal", async () => {
  const suite = fixture();
  const pr = openPreview(suite, 17);
  const unverified = { state: "unknown", reason: "grant-state-unverified" };
  assert.deepEqual(await pr.plan(), unverified);
  recordGrants(suite.world, pr);
  removeEnqueuers(suite.world, pr);
  assert.deepEqual(await pr.plan(), unverified);
  assert.equal((await pr.drain()).state, "observed");
});

test("a stale hold cleanup worker row blocks only its own grant removal plan", async () => {
  const suite = fixture();
  const a = openPreview(suite, 17);
  const b = openPreview(suite, 170);
  recordGrants(suite.world, a);
  recordGrants(suite.world, b);
  const logicalId = previewQueueEnqueuerLogicalId(previewQueueLogicalIds["workspace-reservation-hold-cleanup"], "worker");
  suite.world.putObject(previewStateKey(a.desired.environment_id, logicalId), {});
  const [first, second] = await Promise.all([a.plan(), b.plan()]);
  assert.deepEqual(first, { state: "unknown", reason: "grant-state-unverified" });
  assert.equal(second.state, "planned");
  assert.deepEqual(Object.keys(second.remove.find(({ topic }) => topic === "workspace-reservation-hold-cleanup").grant_generations), ["api"]);
});

test("grant removal plans pin only remaining direct grants for the approved open PR", async () => {
  const suite = fixture();
  const a = openPreview(suite, 17);
  const b = openPreview(suite, 170);
  const topic = previewQueueTopics.at(-1);
  const queue = queueName(a.desired, topic);
  const key = previewQueueStateKey(a.desired.environment_id, topic);
  removeEnqueuers(suite.world, a, previewQueueTopics.slice(0, -1));
  removeEnqueuers(suite.world, b);
  const grant = recordGrants(suite.world, a, [topic])[topic];
  suite.world.queuePolicies.get(queue).etag = "AQID";
  let scanned = false;
  suite.world.duringScan = () => { scanned = true; };
  const [first, second] = await Promise.all([
    a.plan({ desired: b.desired, readLease: assert.fail, queues: assert.fail }),
    b.plan(),
  ]);
  assert.deepEqual(first, {
    state: "planned", environment_id: a.desired.environment_id, head_sha: a.row.head_sha,
    approval_generation: "444", build_generation: "123",
    remove: [{ topic, queue: a.desired.resources.queues[topic], policy_etag: "AQID",
      state_generation: suite.world.objects.get(key).generation,
      grant_generations: Object.fromEntries(previewQueueEnqueuers[topic].map((role) =>
        [role, suite.world.objects.get(grant[role]).generation])) }],
  });
  assert.equal(second.state, "planned");
  assert.equal(second.environment_id, b.desired.environment_id);
  assert.deepEqual(second.remove, []);
  assert.equal((await a.drain()).reason, "enqueue-grants-remain");
  assert.equal((await b.drain()).state, "observed");
  assert.equal(scanned, false);
  assert.ok(suite.calls.every(([, path, method]) => method === "GET" ||
    (method === "POST" && path.endsWith(":getIamPolicy"))));
});

test("incomplete enqueuer evidence never establishes a quiet sample", () => {
  const sample = Object.fromEntries(previewQueueTopics.map(topic => [topic, { state: "absent" }]));
  assert.equal(verifiedDrainSample(sample), true);
  for (const enqueuers of [undefined, null, false, "unknown", ""]) {
    sample[previewQueueTopics.at(-1)] = { state: "present", value: { pending: false, enqueuers } };
    assert.equal(verifiedDrainSample(sample), false);
  }
});

for (const [label, reason, change] of [
  ["policy", "queues-changed", (pr, { world }) => { world.queuePolicies.get(pr.queue).etag = "AQID"; }],
  ["ownership", "queues-changed", (pr, { world }) => world.deploy(pr.desired)],
  ["task", "queues-changed", (pr, { world }) => world.tasks.set(pr.queue, { tasks: [{}] })],
  ["head", "open-pr-changed", (pr) => { pr.pull.head.sha = sha("f"); }],
  ["lease", "controller-changed", (pr) => { pr.lease.acquired = false; }],
  ["approval", "approval-changed", (_, { records }) => { records.get(approvalRecordKey).generation = "999"; }],
  ["build", "build-changed", (pr) => { pr.build.generation = "999"; }],
  ["branch", "database-missing", (_, { branches }) => branches.clear()],
]) {
  test("discard grant plan on changed " + label, async () => {
    const suite = fixture();
    const pr = openPreview(suite, 17);
    suite.world.duringNeon = () => change(pr, suite);
    assert.deepEqual(await pr.plan(), { state: "unknown", reason });
  });
}

test("unverified grant records cannot suppress new work after branch retirement", async () => {
  const suite = fixture();
  const pr = openPreview(suite, 17);
  suite.branches.clear();
  suite.world.duringNeon = () => suite.world.tasks.set(pr.queue, { tasks: [{}] });
  assert.deepEqual(await pr.plan(), { state: "alert", reason: "database-retired-with-work" });
});

test("grant planning waits for dependent work and cannot run after closure", async () => {
  const suite = fixture();
  const pr = openPreview(suite, 17);
  suite.world.tasks.set(pr.queue, { tasks: [{}] });
  assert.equal((await pr.plan()).reason, "queue-draining");
  suite.branches.clear();
  assert.equal((await pr.plan()).reason, "database-retired-with-work");
  suite.branches.set(pr.branch.id, pr.branch);
  suite.world.tasks.clear();
  pr.build.body.owner = { run_id: "9001", run_attempt: "1", workflow_sha: sha("b"), head_sha: sha("c") };
  assert.equal((await pr.plan()).reason, "build-owned");
  assert.equal(suite.world.calls.some(({ url }) => decodeURIComponent(url).includes("Enqueuer")), false);
  pr.pull.state = "closed";
  assert.equal((await pr.plan()).reason, "open-pr-unverified");
});

test("grant plans skip missing queues and refuse an unpinned policy even on a quiet queue", async () => {
  const suite = fixture();
  const pr = openPreview(suite, 17);
  const [missing, empty, ...remaining] = previewQueueTopics;
  suite.world.queues.delete(pr.queue);
  suite.world.objects.delete(previewQueueStateKey(pr.desired.environment_id, missing));
  removeEnqueuers(suite.world, pr, [empty]);
  recordGrants(suite.world, pr, remaining);
  const plan = await pr.plan();
  assert.equal(plan.state, "planned");
  assert.deepEqual(plan.remove.map(({ topic }) => topic), remaining);
  delete suite.world.queuePolicies.get(queueName(pr.desired, remaining.at(-1))).etag;
  assert.deepEqual(await pr.plan(), { state: "unknown", reason: "queues-unverified" });
  assert.equal((await pr.drain()).reason, "enqueue-grants-remain");
});

test("grant rechecks consume only their own original plan and select a fresh canonical target", async () => {
  const suite = fixture();
  const a = openPreview(suite, 17);
  const b = openPreview(suite, 170);
  recordGrants(suite.world, a);
  recordGrants(suite.world, b);
  const first = a.grants();
  const other = b.grants();
  const plan = await first.planQueueGrantRemoval();
  const expected = structuredClone(plan.remove[0]);
  const invalid = { state: "unknown", reason: "grant-plan-unverified" };
  const calls = suite.calls.length;
  assert.deepEqual(await other.recheckQueueGrantRemoval(plan), invalid);
  assert.deepEqual(await first.recheckQueueGrantRemoval(structuredClone(plan)), invalid);
  assert.equal(suite.calls.length, calls);
  plan.remove = [{ queue: b.queue, policy_etag: "AQID" }];
  a.env.PR_NUMBER = b.row.pr_number;
  const [verified, replay] = await Promise.all([
    first.recheckQueueGrantRemoval(plan), first.recheckQueueGrantRemoval(plan),
  ]);
  assert.deepEqual(verified, { state: "verified", target: expected });
  assert.equal(verified.target.topic, previewQueueTopics[0]);
  assert.deepEqual(replay, invalid);
  assert.deepEqual(await first.recheckQueueGrantRemoval(plan), invalid);
  assert.ok(suite.calls.every(([, path, method]) => method === "GET" ||
    (method === "POST" && path.endsWith(":getIamPolicy"))));
});

test("a missing queue returning with no grants invalidates an otherwise identical empty plan", async () => {
  const suite = fixture();
  const pr = openPreview(suite, 17);
  const { queues, objects } = suite.world;
  removeEnqueuers(suite.world, pr);
  const key = previewQueueStateKey(pr.desired.environment_id, previewQueueTopics[0]);
  const queue = queues.get(pr.queue);
  const row = objects.get(key);
  queues.delete(pr.queue);
  objects.delete(key);
  const grants = pr.grants();
  const plan = await grants.planQueueGrantRemoval();
  assert.deepEqual(plan.remove, []);
  queues.set(pr.queue, queue);
  objects.set(key, row);
  assert.deepEqual(await pr.plan(), plan);
  assert.deepEqual(await grants.recheckQueueGrantRemoval(plan), { state: "unknown", reason: "grant-plan-changed" });
});

test("even an empty plan pins idle queues omitted from removal without affecting a sibling", async () => {
  const suite = fixture();
  const a = openPreview(suite, 17);
  const b = openPreview(suite, 170);
  for (const pr of [a, b]) removeEnqueuers(suite.world, pr);
  const first = a.grants();
  const other = b.grants();
  const [left, right] = await Promise.all([first.planQueueGrantRemoval(), other.planQueueGrantRemoval()]);
  assert.deepEqual(left.remove, []);
  suite.world.queuePolicies.get(a.queue).etag = "AQID";
  assert.deepEqual(await Promise.all([first.recheckQueueGrantRemoval(left), other.recheckQueueGrantRemoval(right)]), [
    { state: "unknown", reason: "grant-plan-changed" }, { state: "empty" },
  ]);
});

for (const [label, state, reason, change] of [
  ["approval contents", "unknown", "grant-plan-changed", (pr) => { pr.row.vercel_deployment_id = "dpl_other"; }],
  ["build generation", "unknown", "grant-plan-changed", (pr) => { pr.build.generation = "456"; }],
  ["policy", "unknown", "grant-plan-changed", (pr, { world }) => { world.queuePolicies.get(pr.queue).etag = "AQID"; }],
  ["grant generation", "unknown", "grant-plan-changed", (_, { world }, keys) => {
    const key = keys[previewQueueTopics.at(-1)].api;
    world.putObject(key, world.objects.get(key).body);
  }],
  ["lost lease", "unknown", "controller-unverified", (pr) => { pr.lease.acquired = false; }],
  ["closed PR", "unknown", "open-pr-unverified", (pr) => { pr.pull.state = "closed"; }],
  ["new work", "wait", "queue-draining", (pr, { world }) => world.tasks.set(pr.queue, { tasks: [{}] })],
  ["stranded work", "alert", "database-retired-with-work", (pr, { world, branches }) => {
    branches.clear();
    world.tasks.set(pr.queue, { tasks: [{}] });
    world.duringNeon = () => { pr.lease.acquired = false; };
  }],
]) {
  test("grant recheck consumes the plan on " + label, async () => {
    const suite = fixture();
    const pr = openPreview(suite, 17);
    const keys = recordGrants(suite.world, pr);
    const grants = pr.grants();
    const plan = await grants.planQueueGrantRemoval();
    assert.equal(plan.state, "planned");
    change(pr, suite, keys);
    const result = await grants.recheckQueueGrantRemoval(plan);
    assert.deepEqual([result.state, result.reason], [state, reason]);
    assert.equal(result.target, undefined);
    assert.equal((await grants.recheckQueueGrantRemoval(plan)).reason, "grant-plan-unverified");
  });
}

const plannedDrain = async (suite, number) => {
  const pr = openPreview(suite, number);
  const keys = recordGrants(suite.world, pr);
  const grants = pr.grants();
  const verified = await grants.recheckQueueGrantRemoval(await grants.planQueueGrantRemoval());
  assert.equal(verified.state, "verified");
  return { pr, keys, grants, verified };
};

const clearTopic = (world, { pr, keys }, topic) => {
  world.queuePolicies.set(queueName(pr.desired, topic), { etag: "AQID", bindings: [] });
  for (const key of Object.values(keys[topic])) world.objects.delete(key);
};

test("verify just one cleared queue with a private single-use target, then replan", async () => {
  const suite = fixture();
  const drain = await plannedDrain(suite, 17);
  const { grants, verified, pr } = drain;
  const [topic, next] = previewQueueTopics;
  const invalid = { state: "unknown", reason: "grant-target-unverified" };
  const calls = suite.calls.length;
  assert.deepEqual(await grants.verifyQueueGrantRemoval(structuredClone(verified)), invalid);
  assert.deepEqual(await pr.grants().verifyQueueGrantRemoval(verified), invalid);
  assert.equal(suite.calls.length, calls);
  verified.target.topic = next;
  verified.target.policy_etag = "AQID";
  clearTopic(suite.world, drain, topic);
  assert.deepEqual(await Promise.all([
    grants.verifyQueueGrantRemoval(verified), grants.verifyQueueGrantRemoval(verified),
  ]), [{ state: "observed", topic, enqueuers: "absent" }, invalid]);
  assert.equal((await pr.drain()).reason, "enqueue-grants-remain");
  assert.equal((await grants.planQueueGrantRemoval()).remove[0].topic, next);
  assert.ok(suite.calls.every(([, path, method]) => method === "GET" ||
    (method === "POST" && path.endsWith(":getIamPolicy"))));
});

test("verify a complete synthetic drain one queue at a time without affecting a sibling", async () => {
  const suite = fixture();
  const other = openPreview(suite, 170);
  recordGrants(suite.world, other);
  const drain = await plannedDrain(suite, 17);
  const { grants, pr } = drain;
  let verified = drain.verified;
  for (const topic of previewQueueTopics) {
    assert.equal(verified.target.topic, topic);
    clearTopic(suite.world, drain, topic);
    assert.deepEqual(await grants.verifyQueueGrantRemoval(verified), { state: "observed", topic, enqueuers: "absent" });
    verified = await grants.recheckQueueGrantRemoval(await grants.planQueueGrantRemoval());
  }
  assert.deepEqual(verified, { state: "empty" });
  assert.equal((await grants.verifyQueueGrantRemoval(verified)).reason, "grant-target-unverified");
  assert.equal((await pr.drain()).state, "observed");
  assert.equal((await other.drain()).reason, "enqueue-grants-remain");
});

for (const [label, state, reason, change] of [
  ["unchanged grants", "wait", "enqueue-grants-remain", () => {}],
  ["stale member rows", "unknown", "grant-state-unverified", ({ world }, { pr }) =>
    world.queuePolicies.set(pr.queue, { etag: "AQID", bindings: [] })],
  ["unchanged etag", "unknown", "grant-plan-changed", ({ world }, drain, topic) => {
    clearTopic(world, drain, topic);
    world.queuePolicies.get(drain.pr.queue).etag = drain.verified.target.policy_etag;
  }],
  ["a second queue cleared", "unknown", "grant-plan-changed", ({ world }, drain, topic) => {
    clearTopic(world, drain, topic);
    clearTopic(world, drain, previewQueueTopics[1]);
  }],
  ["a rewritten grant on a remaining queue", "unknown", "grant-plan-changed", ({ world }, drain, topic) => {
    clearTopic(world, drain, topic);
    const [key] = Object.values(drain.keys[previewQueueTopics[1]]);
    world.putObject(key, world.objects.get(key).body);
  }],
  ["a rewritten queue row", "unknown", "grant-plan-changed", ({ world }, drain, topic) => {
    clearTopic(world, drain, topic);
    const key = previewQueueStateKey(drain.pr.desired.environment_id, topic);
    world.putObject(key, world.objects.get(key).body);
  }],
  ["a deleted queue", "unknown", "grant-plan-changed", ({ world }, drain, topic) => {
    clearTopic(world, drain, topic);
    world.queues.delete(drain.pr.queue);
    world.objects.delete(previewQueueStateKey(drain.pr.desired.environment_id, topic));
  }],
  ["another build", "unknown", "grant-plan-changed", ({ world }, drain, topic) => {
    clearTopic(world, drain, topic);
    drain.pr.build.generation = "999";
  }],
  ["a lost lease", "unknown", "controller-unverified", (_, { pr }) => { pr.lease.acquired = false; }],
  ["pending work", "wait", "queue-draining", ({ world }, { pr }) => world.tasks.set(pr.queue, { tasks: [{}] })],
  ["stranded work", "alert", "database-retired-with-work", ({ branches, world }, { pr }) => {
    branches.clear();
    world.tasks.set(pr.queue, { tasks: [{}] });
  }],
]) {
  test("consume the verification on " + label, async () => {
    const suite = fixture();
    const drain = await plannedDrain(suite, 17);
    change(suite, drain, previewQueueTopics[0]);
    const { grants, verified } = drain;
    const result = await grants.verifyQueueGrantRemoval(verified);
    assert.deepEqual([result.state, result.reason], [state, reason]);
    assert.equal((await grants.verifyQueueGrantRemoval(verified)).reason, "grant-target-unverified");
  });
}

for (const method of ["inspect", "drain", "plan"]) {
  test("standalone " + method + " retains the original dispatch across awaits", async () => {
    const suite = fixture();
    const pr = method === "inspect" ? suite.add(17, true) : openPreview(suite, 17);
    const dispatch = controller(suite, pr);
    if (method === "plan") recordGrants(suite.world, pr);
    const expected = await dispatch[method]();
    assert.notEqual(expected.state, "unknown");
    const result = dispatch[method]();
    dispatch.env.PR_NUMBER = "170";
    assert.deepEqual(await result, expected);
  });
}
