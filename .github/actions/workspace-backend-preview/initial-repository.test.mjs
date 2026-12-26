import { immutableRepository, registryKey } from "./registry.test-utils.mjs";
import { previewRegistryRow } from "./registry-state.test-utils.mjs";
import { createPreviewBuildController } from "./preview-build-controller.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { previewSandboxProject } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { beforeRepository, firstRollout, missingResources, setup, sha } from "./provider-inventory.test-utils.mjs";

const sharedGrant = { role: "roles/cloudtasks.enqueuer", members: [`serviceAccount:workspace-api@${previewSandboxProject}.iam.gserviceaccount.com`] };
const required = { state: "repository-required" };
const refusal = (reason) => ({ state: "refused", reason });
const registry = (url) => url.hostname === "artifactregistry.googleapis.com";

test("the first requested repository is distinct from an absent head tag and never authorizes a build", async () => {
  const suite = setup();
  const a = beforeRepository(suite, 1);
  const b = beforeRepository(suite, 2);
  const c = firstRollout(suite, 3);
  const [first, second, published] = await Promise.all([a, b, c].map(({ controller }) => controller.planRollout()));
  assert.deepEqual(first, required);
  assert.deepEqual(second, required);
  assert.equal(published.state, "planned");
  assert.equal(published.action, "provision");
  for (const { controller, requests, desired } of [a, b]) {
    assert.ok(!requests.some(([host]) => host.endsWith("-docker.pkg.dev")));
    const paths = requests.filter(([host]) => host === "artifactregistry.googleapis.com").map(([, path]) => path);
    assert.deepEqual(paths, Array(2).fill("/v1/" + immutableRepository(desired).name));
    assert.deepEqual(await controller.prepareProvision(first), refusal("rollout-unverified"));
    assert.deepEqual(await controller.prepareProbe(first), refusal("rollout-unverified"));
  }
  assert.deepEqual(suite.writes, []);
});

for (const [label, change, reason] of [
  ["a missing build record", ({ candidate }) => { candidate.entry.unavailable = true; }, "build-unverified"],
  ["a busy build", ({ candidate }) => {
    candidate.entry.record.owner = { run_id: "501", run_attempt: "1", workflow_sha: sha("f"), head_sha: sha("a") };
  }, "build-unverified"],
  ["residual stage rows", (_, data) => { data.stage = { nextPageToken: "more" }; }, "stage-not-verified-empty"],
  ["a record-stack row alone", ({ desired }, data) => {
    data.recordStage = () => ({ items: [{ name: "DeskohubWorkspacePreviewRecord/" + desired.environment_id + "/deployment-record.json" }] });
  }, "stage-not-verified-empty"],
  ["an unreadable record stack", (_, data) => { data.recordStage = () => ({ items: [], nextPageToken: "more" }); },
    "stage-not-verified-empty"],
  ["service state", (_, data) => { data.services = { services: [{}] }; }, "preview-not-verified-empty"],
  ["a leftover account", (_, data) => { data.accounts = { accounts: [{}] }; }, "preview-not-verified-empty"],
  ["a leftover secret", (_, data) => { data.secrets = { secrets: [{}] }; }, "preview-not-verified-empty"],
  ["a project grant", (_, data) => {
    data.grants = { etag: "test", bindings: [sharedGrant] };
  }, "project-queue-enqueuer"],
]) {
  test("no repository request with " + label, async () => {
    const data = {};
    const suite = setup();
    const own = beforeRepository(suite, 1, data);
    const sibling = beforeRepository(suite, 2);
    change(own, data);
    assert.deepEqual(await own.controller.planRollout(), refusal(reason));
    assert.deepEqual(await sibling.controller.planRollout(), required);
    assert.deepEqual(suite.writes, []);
  });
}

for (const [label, reply, reason] of [
  ["bare 404", () => new Response(null, { status: 404 }), "registry-unverified"],
  ["read denied", () => new Response(null, { status: 403 }), "registry-unverified"],
  ["a repository that appears during inspection", ({ desired }) => Response.json(immutableRepository(desired)), "registry-unverified"],
  ["idle row rewritten", ({ candidate }) => { candidate.entry.generation = "454"; }, "build-changed"],
  ["loss of lease", ({ lease }) => { lease.acquired = false; }, "checkpoint-stale"],
]) {
  test("the final registry inspection catches " + label, async () => {
    const suite = setup();
    let reads = 0;
    const run = beforeRepository(suite, 1, {}, (url, _, current) => {
      if (registry(url) && ++reads === 2) return reply(current);
    });
    assert.deepEqual(await run.controller.planRollout(), refusal(reason));
    assert.deepEqual(suite.writes, []);
  });
}

test("federation, every PR queue and regional image references must all be verifiable", async () => {
  for (const [label, expected] of [
    ["pool", "frontend-federation-unverified"],
    ["queue", "preview-not-verified-empty"],
    ["revision", "image-references-unverified"],
    ["grant", "project-queue-enqueuer"],
    ["binding", "binding-changed"],
  ]) {
    const suite = setup();
    if (label === "pool") suite.federation.pool.disabled = true;
    const run = beforeRepository(suite, 1, {}, (url, _, { desired }) => {
      if (url.hostname === "cloudtasks.googleapis.com") {
        if (label === "queue") return Response.json({}, { status: 403 });
        if (label === "binding") suite.world.deployments.clear();
        if (label === "grant") suite.projectPolicy.bindings = [sharedGrant];
      }
      if (label === "revision" && url.searchParams.get("fields")?.startsWith("revisions(") &&
          url.searchParams.get("fields").includes("containers")) {
        const { region, project, image_repository } = desired.resources;
        const name = `projects/${project}/locations/${region}/services/sibling/revisions/sibling-old`;
        const image = image_repository + "@sha256:" + "f".repeat(64);
        return Response.json({ revisions: [{ name, containers: [{ image }] }] });
      }
    });
    assert.deepEqual(await run.controller.planRollout(), refusal(expected), label);
    assert.deepEqual(suite.writes, []);
  }
});

test("a missing registry at rollout recheck is a change, never permission to start over", async () => {
  const suite = setup();
  const { options, desired } = firstRollout(suite, 1);
  let removed = false;
  const controller = createPreviewBuildController({
    ...options,
    request: (input, init) => {
      const url = new URL(input);
      if (removed && registry(url)) return missingResources(url);
      return options.request(input, init);
    },
  });
  const plan = await controller.planRollout();
  assert.equal(plan.state, "planned");
  removed = true;
  assert.equal(suite.registryState.objects.delete(registryKey(desired)), true);
  assert.deepEqual(await controller.recheckRollout(plan), refusal("rollout-changed"));
  assert.deepEqual(await controller.planRollout(), required);
  assert.deepEqual(suite.writes, []);
});

test("the create checkpoint belongs to a fresh inspection and can be used once", async () => {
  const suite = setup();
  const a = beforeRepository(suite, 1);
  const b = beforeRepository(suite, 2);
  assert.deepEqual(await a.controller.planRollout(), required);
  const [first, second] = await Promise.all([a, b].map((run) => run.controller.prepareRegistry()));
  for (const proof of [first, second]) {
    assert.equal(proof.state, "prepared");
    assert.equal(JSON.stringify(proof), '{"state":"prepared"}');
  }
  assert.deepEqual(await Promise.all([first.beforeCreate(), first.beforeCreate(), second.beforeCreate()]), [true, false, true]);
  assert.equal(await first.beforeCreate(), false);
  assert.deepEqual(suite.writes, []);
});

for (const [label, change] of [
  ["idle build generation", (run) => { run.candidate.entry.generation = "454"; }],
  ["lease", (run) => { run.lease.acquired = false; }],
  ["stage", (_, data) => { data.stage = { nextPageToken: "more" }; }],
  ["project access", (_, data) => { data.grants = { etag: "test", bindings: [sharedGrant] }; }],
  ["demand", (_, data, suite) => { suite.world.prs.get(1).body = "## E2E flows\n- payments\n"; }],
  ["Vercel binding", (_, data, suite) => { suite.world.deployments.clear(); }],
  ["repository", (_, data) => { data.created = true; }],
  ["deployment confirmation", (_, data) => { data.damaged = "confirmation"; }],
  ["closure receipt", (_, data) => { data.damaged = "closure"; }],
]) {
  test("do not create after drift in " + label, async () => {
    const suite = setup();
    const data = {};
    const run = beforeRepository(suite, 1, data, (url, init, { desired }) => {
      if (data.created && registry(url)) return Response.json(immutableRepository(desired));
      if (data.damaged === "confirmation" && url.host === "storage.googleapis.com" &&
          url.searchParams.get("softDeleted") === "true" &&
          url.searchParams.get("prefix")?.startsWith("preview-deployment-confirmations/v1/")) {
        return Response.json({ items: [{
          bucket: "deskohub-workspace-sandbox-preview-environments-state",
          name: url.searchParams.get("prefix"),
          generation: "919",
        }] });
      }
      if (data.damaged === "closure" && url.host === "storage.googleapis.com" &&
          url.searchParams.get("softDeleted") === "true" &&
          url.searchParams.get("prefix")?.startsWith("preview-drains/v1/")) {
        return Response.json({ items: [{
          bucket: "deskohub-workspace-sandbox-preview-environments-state",
          name: url.searchParams.get("prefix"),
          generation: "919",
        }] });
      }
    });
    const guard = await run.controller.prepareRegistry();
    assert.equal(guard.state, "prepared");
    change(run, data, suite);
    assert.equal(await guard.beforeCreate(), false);
    assert.equal(await guard.beforeCreate(), false);
    assert.equal(await guard.confirm({}), false);
    assert.deepEqual(suite.writes, []);
  });
}

test("a previous read-only report cannot stand in for the current lease", async () => {
  const suite = setup();
  const run = beforeRepository(suite, 1);
  assert.deepEqual(await run.controller.planRollout(), required);
  run.lease.acquired = false;
  assert.equal((await run.controller.prepareRegistry()).state, "refused");
  assert.deepEqual(suite.writes, []);
});

for (const label of ["settled", "missing row", "wrong generation", "wrong creation", "rewritten", "not empty", "lease", "closure"]) {
  test("confirm only the exact empty repository created by this request: " + label, async () => {
    const suite = setup();
    let created;
    const run = beforeRepository(suite, 1, {}, (url) => {
      if (created && label === "closure" && url.host === "storage.googleapis.com" &&
          url.searchParams.get("softDeleted") === "true" &&
          url.searchParams.get("prefix")?.startsWith("preview-drain-confirmations/v1/")) {
        return Response.json({ items: [{
          bucket: "deskohub-workspace-sandbox-preview-environments-state",
          name: url.searchParams.get("prefix"),
          generation: "919",
        }] });
      }
      if (!created || !registry(url)) return;
      if (url.pathname.endsWith("/dockerImages")) {
        if (label === "rewritten") created.record();
        return Response.json(label === "not empty" ? { dockerImages: [{}] } : {});
      }
      return Response.json(created.repository);
    });
    const guard = await run.controller.prepareRegistry();
    assert.equal(guard.state, "prepared");
    assert.equal(await guard.beforeCreate(), true);
    const { desired } = run;
    const repository = immutableRepository(desired);
    const key = registryKey(desired);
    const record = () => suite.registryState.putObject(key, previewRegistryRow(desired, repository.createTime));
    created = { repository, record };
    if (label !== "missing row") record();
    const generation = suite.registryState.objects.get(key)?.generation;
    if (label === "lease") run.lease.acquired = false;
    const receipt = {
      created: label === "wrong creation" ? "2026-12-01T10:00:01Z" : repository.createTime,
      generation: label === "wrong generation" ? "999" : generation,
    };
    assert.deepEqual(await Promise.all([guard.confirm(receipt), guard.confirm(receipt)]), [label === "settled", false]);
    assert.deepEqual(suite.writes, []);
  });
}
